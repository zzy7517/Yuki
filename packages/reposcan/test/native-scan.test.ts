import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { scanNested } from "../src/scan";
import {
  walkProjectFiles,
  workspaceFilesFs,
  nodeProjectFilesFs,
} from "../src/project-files";
import { Walk } from "../src/walk";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "yuki scan-"));
  roots.push(root);
  for (const dir of ["lib/A/.git", "bare", "node_modules/B/.git"]) {
    mkdirSync(join(root, dir, "objects"), { recursive: true });
    mkdirSync(join(root, dir, "refs"));
    writeFileSync(join(root, dir, "HEAD"), "ref: refs/heads/main\n");
  }
  writeFileSync(join(root, "bare/config"), "[core]\n bare = true\n");
  mkdirSync(join(root, "linked"));
  writeFileSync(join(root, "linked/.git"), "gitdir: ../lib/A/.git\n");
  writeFileSync(join(root, "lib/A/项目.ts"), "");
  if (process.platform !== "win32") {
    symlinkSync("lib", join(root, "alias"));
  }
  return root;
}

it("finds bare, linked and nested repos and confines editable workspace paths", async () => {
  const root = fixture();
  const scan = await scanNested(root);
  expect(scan.repositories.map((repo) => repo.name)).toEqual([
    "bare",
    "linked",
    "A",
  ]);
  const { files } = await walkProjectFiles(workspaceFilesFs, root);
  expect(files).toEqual(["bare/HEAD", "bare/config", "lib/A/项目.ts"]);
});

it("preserves the path order and stops only if another file exists", async () => {
  const root = fixture();
  for (const folder of ["a", "a.b"]) {
    mkdirSync(join(root, folder));
    writeFileSync(join(root, folder, "🌲.ts"), "");
  }
  expect(await walkProjectFiles(workspaceFilesFs, root, 2)).toEqual({
    files: ["a.b/🌲.ts", "a/🌲.ts"],
    truncated: true,
  });
  const all = await walkProjectFiles(nodeProjectFilesFs, root, 100);
  if (process.platform !== "win32") {
    expect(all.files).toContain("alias/A/项目.ts");
  }
  expect(
    await walkProjectFiles(nodeProjectFilesFs, root, all.files.length),
  ).toEqual(all);
  expect(
    await walkProjectFiles(
      workspaceFilesFs,
      join(root, "missing"),
      1,
      "search",
    ),
  ).toEqual({ files: [], truncated: true });
});
it("charges probes once, including skipped symbolic links", () => {
  const walk = new Walk("search", 10, 2);
  expect(walk.next("skip")).toBe("ignore");
  expect(walk.next("unknown")).toBe("probe");
  expect(walk.next("probedFile")).toBe("emit");
  expect(walk.truncated).toBe(false);
  expect(walk.next("file")).toBe("stop");
  expect(walk.truncated).toBe(true);
});
