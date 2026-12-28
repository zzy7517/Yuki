import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { nativeScan } from "../src/native-scan";
import {
  MAX_DEPTH,
  MAX_REPOSITORIES,
  SKIPPED_PROJECT_DIRS,
  scanNested,
} from "../src/scan";
import {
  walkProjectFiles,
  workspaceFilesFs,
  nodeProjectFilesFs,
  MAX_LOOKED,
} from "../src/project-files";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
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

it("keeps the Node scanner available when native execution is disabled", async () => {
  vi.stubEnv("YUKI_NATIVE", "0");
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

it.runIf(process.env.YUKI_TEST_NATIVE === "1")(
  "matches both JS walks without falling back",
  async () => {
    const root = fixture();
    const request = {
      root,
      skip: [...SKIPPED_PROJECT_DIRS],
      limit: MAX_REPOSITORIES,
      depth: MAX_DEPTH,
      budget: MAX_LOOKED,
      discover: true,
      confined: true,
      search: false,
    };
    vi.stubEnv("YUKI_NATIVE", "0");
    const nested = await scanNested(root);
    vi.stubEnv("YUKI_NATIVE", "1");
    expect(await nativeScan(request)).toEqual({
      paths: ["bare", "linked", "lib/A"],
      truncated: false,
    });
    expect(await scanNested(root)).toEqual(nested);
    expect(await nativeScan({ ...request, limit: 1 })).toEqual({
      paths: ["bare"],
      truncated: true,
    });
    for (const folder of ["a", "a.b"]) {
      mkdirSync(join(root, folder));
      writeFileSync(join(root, folder, "index.ts"), "");
    }
    expect(
      await nativeScan({ ...request, discover: false, budget: 1 }),
    ).toEqual({
      paths: [],
      truncated: true,
    });
    expect(
      await nativeScan({
        ...request,
        root: join(root, "missing"),
        discover: false,
        search: true,
      }),
    ).toEqual({
      paths: [],
      truncated: true,
    });
    for (const confined of [true, false]) {
      for (const limit of [1, 4, 100]) {
        vi.stubEnv("YUKI_NATIVE", "0");
        const expected = await walkProjectFiles(
          confined ? workspaceFilesFs : nodeProjectFilesFs,
          root,
          limit,
        );
        vi.stubEnv("YUKI_NATIVE", "1");
        expect(
          await nativeScan({ ...request, limit, discover: false, confined }),
        ).toEqual({
          paths: expected.files,
          truncated: expected.truncated,
        });
      }
    }
    writeFileSync(join(root, "🌲.ts"), "");
    expect(await nativeScan({ ...request, discover: false })).toBeUndefined();
    const { files } = await walkProjectFiles(workspaceFilesFs, root);
    expect(files).toContain("🌲.ts");
  },
);
