import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverClientTestFiles,
  parseShardSpec,
  partitionShards,
  weightClientTestFile,
  weightHostTestFile,
  runClientShard,
} from "../../../scripts/ci-test-shard.mjs";

const repoRoot = resolve(import.meta.dirname, "../../..");
const tempDirs: string[] = [];

function scratch(prefix = "ci-shard-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseShardSpec", () => {
  it("accepts valid 1-based shard specs", () => {
    expect(parseShardSpec("1/4")).toEqual({ index: 1, total: 4 });
    expect(parseShardSpec("4/4")).toEqual({ index: 4, total: 4 });
    expect(parseShardSpec("1/1")).toEqual({ index: 1, total: 1 });
  });

  it("rejects out-of-range or malformed specs", () => {
    for (const bad of ["0/4", "5/4", "1/0", "-1/4", "1.5/4", "abc", "1/2/3"]) {
      expect(() => parseShardSpec(bad), `expected ${bad} to throw`).toThrow();
    }
  });
});

describe("partitionShards", () => {
  it("covers every file exactly once across shards regardless of input order", () => {
    const entries = [
      { file: "a.test.ts", weight: 10 },
      { file: "b.test.ts", weight: 50 },
      { file: "c.test.ts", weight: 30 },
      { file: "d.test.ts", weight: 20 },
      { file: "e.test.ts", weight: 40 },
      { file: "f.test.ts", weight: 10 },
      { file: "g.test.ts", weight: 5 },
    ];

    for (const total of [1, 2, 3, 4]) {
      const forward = partitionShards(entries, total);
      const reversed = partitionShards([...entries].reverse(), total);
      expect(forward).toEqual(reversed);

      const flat = forward.flat();
      expect(flat.length).toBe(entries.length);
      expect(new Set(flat)).toEqual(new Set(entries.map((e) => e.file)));
    }
  });

  it("spreads heavy SSH-like files across separate shards instead of clustering them", () => {
    const entries = [
      { file: "apps/host/test/ssh-remote.test.ts", weight: 92_000 },
      { file: "apps/host/test/ssh-agents-streams.test.ts", weight: 62_000 },
      { file: "apps/host/test/ssh-agents-restart.test.ts", weight: 56_000 },
      { file: "apps/host/test/ssh-agents.test.ts", weight: 54_000 },
      { file: "apps/host/test/task-runs.test.ts", weight: 125_000 },
      { file: "apps/host/test/ssh.test.ts", weight: 49_000 },
      { file: "apps/host/test/ssh-connection.test.ts", weight: 36_000 },
      { file: "apps/host/test/small-a.test.ts", weight: 2000 },
      { file: "apps/host/test/small-b.test.ts", weight: 2000 },
    ];

    const shards = partitionShards(entries, 4);
    const weightByFile = new Map(entries.map((e) => [e.file, e.weight]));
    const loads = shards.map((bucket) =>
      bucket.reduce((sum, file) => sum + (weightByFile.get(file) ?? 0), 0),
    );
    const maxLoad = Math.max(...loads);
    const minLoad = Math.min(...loads);

    // The four heaviest files land in four distinct shards; max shard stays bounded by task-runs.
    expect(maxLoad).toBeLessThanOrEqual(130_000);
    expect(minLoad).toBeGreaterThanOrEqual(100_000);
  });

  it("fails closed on duplicate files or invalid weights", () => {
    expect(() =>
      partitionShards(
        [
          { file: "a.test.ts", weight: 10 },
          { file: "a.test.ts", weight: 20 },
        ],
        2,
      ),
    ).toThrow(/Duplicate/u);
    expect(() =>
      partitionShards([{ file: "a.test.ts", weight: -1 }], 2),
    ).toThrow(/Invalid weight/u);
  });
});

describe("client test discovery and weighting", () => {
  it("skips dot-directories and non-test files while weighting .test.tsx by size and .test.ts as 1", () => {
    const dir = scratch();
    mkdirSync(join(dir, ".native"), { recursive: true });
    mkdirSync(join(dir, "fixtures"), { recursive: true });
    mkdirSync(join(dir, "nested"), { recursive: true });

    writeFileSync(join(dir, "ui.test.tsx"), "x".repeat(4096));
    writeFileSync(join(dir, "unit.test.ts"), "y".repeat(4096));
    writeFileSync(join(dir, "nested", "deep.test.tsx"), "z".repeat(512));
    writeFileSync(join(dir, ".native", "ime.test.tsx"), "ignored");
    writeFileSync(join(dir, "fixtures", "ui.tsx"), "fixture");
    writeFileSync(join(dir, "helper.ts"), "helper");
    writeFileSync(join(dir, "runner.cjs"), "cjs");

    const files = discoverClientTestFiles(dir);
    expect(files).toEqual([
      "nested/deep.test.tsx",
      "ui.test.tsx",
      "unit.test.ts",
    ]);
    expect(weightClientTestFile(join(dir, "ui.test.tsx"))).toBe(4096);
    expect(weightClientTestFile(join(dir, "unit.test.ts"))).toBe(1);
    expect(weightHostTestFile(join(dir, "unit.test.ts"))).toBe(4096);
  });

  it("discovers real apps/client/test files cleanly and partitions them completely", () => {
    const testDir = join(repoRoot, "apps", "client", "test");
    const files = discoverClientTestFiles(testDir);
    expect(files.length).toBeGreaterThan(100);
    expect(files.some((f) => f.startsWith(".native"))).toBe(false);

    const shards = partitionShards(
      files.map((file) => ({
        file,
        weight: weightClientTestFile(join(testDir, file)),
      })),
      4,
    );
    expect(shards.flat().length).toBe(files.length);
    expect(new Set(shards.flat())).toEqual(new Set(files));
  });
});

describe("client shard execution", () => {
  it("passes each client file once, without moving files or starting the entire suite", async () => {
    const root = scratch();
    const app = join(root, "apps", "client");
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(app, "test", "nested"), { recursive: true });
    const files = [
      ...Array.from({ length: 16 }, (_, i) => `ui-${i}.test.tsx`),
      "nested/b.test.ts",
      "task-workspace.test.tsx",
      "leader-workspace.test.tsx",
    ];
    for (const file of files) {
      writeFileSync(join(app, "test", file), "fixture");
    }
    writeFileSync(
      join(root, "scripts", "nsh.mjs"),
      String.raw`import { appendFileSync, existsSync } from "node:fs";
       if (!${JSON.stringify(files)}.every(f => existsSync("test/" + f))) process.exit(1);
       appendFileSync("calls", process.argv.slice(2).join(" ") + "\n");`,
    );
    for (let index = 1; index <= 8; index += 1) {
      const result = await runClientShard({ index, total: 8 }, root);
      expect(result.code).toBe(0);
    }
    const calls = readFileSync(join(app, "calls"), "utf8").trim().split("\n");
    expect(calls).toHaveLength(8);
    expect(calls).toContain(`test ${join("test", "task-workspace.test.tsx")}`);
    expect(calls).toContain(
      `test ${join("test", "leader-workspace.test.tsx")}`,
    );
    const paths = calls.flatMap((call) => {
      const [command, ...args] = call.split(" ");
      expect(command).toBe("test");
      expect(args.length).toBeGreaterThan(0);
      return args;
    });
    expect(paths.toSorted()).toEqual(
      files.map((f) => join("test", f)).toSorted(),
    );
  });
});

describe("Commit gate workflow wiring", () => {
  it("uses a locked TSX library with the prebuilt NSH runner", () => {
    const readClient = (file: string): unknown =>
      JSON.parse(readFileSync(join(repoRoot, "apps", "client", file), "utf8"));
    const config = readClient("nsh.json");
    expect(config).not.toHaveProperty("rust");
    expect(config).toMatchObject({
      dependencies: { "shadcn-nsh": { github: "aningdev/shadcn-nsh" } },
    });
    const commit: unknown = expect.stringMatching(/^[0-9a-f]{40}$/u);
    const library: unknown = expect.objectContaining({
      name: "shadcn-nsh",
      commit,
    });
    const packages: unknown = expect.arrayContaining([library]);
    expect(readClient("nsh.lock")).toMatchObject({ packages });
  });

  it("shards both host and client suites with full CI concurrency and no duplicate Client UI workflow", () => {
    const checkYml = readFileSync(
      join(repoRoot, ".github", "workflows", "check.yml"),
      "utf8",
    );
    expect(checkYml).toContain(
      "node scripts/ci-test-shard.mjs host ${{ matrix.shard }}/4",
    );
    expect(checkYml).toContain("shard: [1, 2, 3, 4, 5, 6, 7, 8]");
    expect(checkYml).toContain(
      "node scripts/ci-test-shard.mjs client ${{ matrix.shard }}/8",
    );
    expect(checkYml).not.toContain("prepare-client");
    expect(checkYml).not.toContain("cargo test");
    expect(checkYml).toContain("apps/client/nsh.lock");
    expect(checkYml).toContain("~/.nsh/nshms/github.com/aningdev/shadcn-nsh");
    expect(checkYml).toContain('YUKI_NSH_TEST_JOBS: "4"');
    expect(checkYml).toContain('YUKI_NSH_NO_LOCK: "1"');
    expect(
      existsSync(join(repoRoot, ".github", "workflows", "client-ui.yml")),
    ).toBe(false);
  });
});
