#!/usr/bin/env node
/**
 * Deterministic, weight-balanced test sharding for Commit gate CI.
 *
 * Usage:
 *   node scripts/ci-test-shard.mjs host <index>/<total>
 *   node scripts/ci-test-shard.mjs client <index>/<total>
 *
 * Host shards query `vitest list --filesOnly` directly so `vitest.config.ts` remains the single
 * source of truth. Client shards scan `apps/client/test` (skipping dot-directories such as
 * `.native`) and temporarily park non-shard test files outside `apps/client` while `nsh test` runs,
 * restoring them unconditionally on exit.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const CLIENT_TEST_FILE = /\.test\.tsx?$/u;

function compareCodeUnits(a, b) {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/** Parse and validate `<index>/<total>` (1-based). */
export function parseShardSpec(raw) {
  if (typeof raw !== "string") {
    throw new Error(`Invalid shard spec: ${String(raw)}`);
  }
  const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(raw.trim());
  if (match === null) {
    throw new Error(
      `Invalid shard spec "${raw}": expected "<index>/<total>" with positive integers.`,
    );
  }
  const index = Number.parseInt(match[1], 10);
  const total = Number.parseInt(match[2], 10);
  if (
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(total) ||
    index < 1 ||
    index > total
  ) {
    throw new Error(
      `Invalid shard spec "${raw}": shard index ${String(index)} must be between 1 and ${String(total)}.`,
    );
  }
  return { index, total };
}

/**
 * Partition weighted test files into `totalShards` buckets using deterministic Longest Processing
 * Time (LPT) greedy bin-packing. Every input file appears in exactly one shard, independent of
 * input order.
 */
export function partitionShards(entries, totalShards) {
  if (!Number.isSafeInteger(totalShards) || totalShards < 1) {
    throw new Error(
      `totalShards must be a positive integer, got ${String(totalShards)}.`,
    );
  }
  const seen = new Set();
  const normalized = entries.map((entry) => {
    if (typeof entry.file !== "string" || entry.file.length === 0) {
      throw new Error("Shard entry file path must be a non-empty string.");
    }
    if (seen.has(entry.file)) {
      throw new Error(`Duplicate test file in shard input: ${entry.file}`);
    }
    seen.add(entry.file);
    if (!Number.isFinite(entry.weight) || entry.weight < 0) {
      throw new Error(
        `Invalid weight for ${entry.file}: ${String(entry.weight)}`,
      );
    }
    return { file: entry.file, weight: entry.weight };
  });

  normalized.sort((a, b) => {
    if (b.weight !== a.weight) {
      return b.weight - a.weight;
    }
    return compareCodeUnits(a.file, b.file);
  });

  const buckets = Array.from({ length: totalShards }, () => []);
  const loads = Array.from({ length: totalShards }, () => 0);

  for (const item of normalized) {
    let target = 0;
    for (let i = 1; i < totalShards; i += 1) {
      if (loads[i] < loads[target]) {
        target = i;
      }
    }
    buckets[target].push(item.file);
    loads[target] += item.weight;
  }

  for (const bucket of buckets) {
    bucket.sort(compareCodeUnits);
  }
  return buckets;
}

/**
 * Discover client test files under `testDir` matching `nsh test`'s discovery rules: recursive scan
 * for `*.test.ts` and `*.test.tsx`, skipping dot-directories (e.g. `.native`) and `node_modules`.
 */
export function discoverClientTestFiles(testDir) {
  const results = [];
  const walk = (absDir, relPrefix) => {
    const dirents = readdirSync(absDir, { withFileTypes: true });
    for (const dirent of dirents) {
      if (dirent.name.startsWith(".") || dirent.name === "node_modules") {
        continue;
      }
      const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const abs = join(absDir, dirent.name);
      if (dirent.isDirectory()) {
        walk(abs, rel);
      } else if (dirent.isFile() && CLIENT_TEST_FILE.test(dirent.name)) {
        results.push(rel);
      }
    }
  };
  walk(testDir, "");
  results.sort(compareCodeUnits);
  return results;
}

/**
 * Weight a client test file for LPT balancing. Headless UI `.test.tsx` files dominate runtime
 * (~99.9% of total time) and scale with file size; pure logic `.test.ts` files run in ~0ms.
 */
export function weightClientTestFile(absPath) {
  const size = statSync(absPath).size;
  if (absPath.endsWith(".test.tsx")) {
    return Math.max(1, size);
  }
  return 1;
}

/** Weight a Vitest file by byte size for LPT balancing. */
export function weightHostTestFile(absPath) {
  return Math.max(1, statSync(absPath).size);
}

/**
 * Temporarily move `excludedFiles` (relative to `baseDir`) into a unique directory under
 * `parkParentDir` on the same filesystem, run `fn`, and restore every moved file unconditionally.
 */
export async function withExcludedFilesParked(
  { baseDir, excludedFiles, parkParentDir },
  fn,
) {
  if (excludedFiles.length === 0) {
    return await fn();
  }
  const parkDir = mkdtempSync(join(parkParentDir, ".ci-shard-park-"));
  const moved = [];
  const restoreErrors = [];
  let result;
  let fnError;
  let hasFnError = false;
  try {
    for (const rel of excludedFiles) {
      const src = join(baseDir, rel);
      const dst = join(parkDir, rel);
      mkdirSync(dirname(dst), { recursive: true });
      renameSync(src, dst);
      moved.push([src, dst]);
    }
    result = await fn();
  } catch (error) {
    fnError = error;
    hasFnError = true;
  } finally {
    for (let i = moved.length - 1; i >= 0; i -= 1) {
      const [src, dst] = moved[i];
      try {
        mkdirSync(dirname(src), { recursive: true });
        renameSync(dst, src);
      } catch (error) {
        restoreErrors.push(error);
      }
    }
    if (restoreErrors.length === 0) {
      rmSync(parkDir, { recursive: true, force: true });
    }
  }
  if (restoreErrors.length > 0) {
    const errors = hasFnError ? [fnError, ...restoreErrors] : restoreErrors;
    throw new AggregateError(
      errors,
      `Failed to restore parked test files from ${parkDir}`,
    );
  }
  if (hasFnError) {
    throw fnError;
  }
  return result;
}

function runChild(command, argv, cwd) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, argv, { cwd, stdio: "inherit" });
    const listeners = [];
    for (const sig of ["SIGINT", "SIGTERM"]) {
      const onSig = () => {
        child.kill(sig);
      };
      process.on(sig, onSig);
      listeners.push([sig, onSig]);
    }
    const cleanup = () => {
      for (const [sig, onSig] of listeners) {
        process.off(sig, onSig);
      }
    };
    child.once("error", (error) => {
      cleanup();
      rejectPromise(error);
    });
    child.once("exit", (code, signal) => {
      cleanup();
      resolvePromise({ code, signal });
    });
  });
}

function listVitestFiles(repoRoot) {
  const vitestBin = join(repoRoot, "node_modules", "vitest", "vitest.mjs");
  if (!existsSync(vitestBin)) {
    throw new Error(
      `Vitest entrypoint not found at ${vitestBin}: run \`pnpm install\` first.`,
    );
  }
  const listed = spawnSync(
    process.execPath,
    [vitestBin, "list", "--filesOnly"],
    {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (listed.error !== undefined || listed.status !== 0) {
    const detail =
      listed.error?.message ??
      (listed.stderr?.trim() || `exit status ${String(listed.status)}`);
    throw new Error(`vitest list --filesOnly failed: ${detail}`);
  }
  const files = listed.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (files.length === 0) {
    throw new Error("vitest list --filesOnly returned no test files.");
  }
  for (const file of files) {
    if (!existsSync(join(repoRoot, file))) {
      throw new Error(
        `Unexpected non-file line from vitest list --filesOnly: ${file}`,
      );
    }
  }
  return { vitestBin, files };
}

async function runHostShard(spec, repoRoot) {
  const { vitestBin, files } = listVitestFiles(repoRoot);
  const entries = files.map((file) => ({
    file,
    weight: weightHostTestFile(join(repoRoot, file)),
  }));
  const shards = partitionShards(entries, spec.total);
  const selected = shards[spec.index - 1];
  console.log(
    `[ci-shard] host ${String(spec.index)}/${String(spec.total)}: ${String(selected.length)}/${String(files.length)} files`,
  );
  if (selected.length === 0) {
    return { code: 0, signal: null };
  }
  return runChild(process.execPath, [vitestBin, "run", ...selected], repoRoot);
}

async function runClientShard(spec, repoRoot) {
  const clientDir = join(repoRoot, "apps", "client");
  const testDir = join(clientDir, "test");
  const files = discoverClientTestFiles(testDir);
  if (files.length === 0) {
    throw new Error(`No client test files found under ${testDir}.`);
  }
  const entries = files.map((file) => ({
    file,
    weight: weightClientTestFile(join(testDir, file)),
  }));
  const shards = partitionShards(entries, spec.total);
  const selected = shards[spec.index - 1];
  const selectedSet = new Set(selected);
  const excludedFiles = files.filter((file) => !selectedSet.has(file));
  console.log(
    `[ci-shard] client ${String(spec.index)}/${String(spec.total)}: ${String(selected.length)}/${String(files.length)} files`,
  );
  if (selected.length === 0) {
    return { code: 0, signal: null };
  }
  const nshScript = join(repoRoot, "scripts", "nsh.mjs");
  return withExcludedFilesParked(
    { baseDir: testDir, excludedFiles, parkParentDir: repoRoot },
    () => runChild(process.execPath, [nshScript, "test"], clientDir),
  );
}

async function main() {
  const [suite, rawSpec, ...extra] = process.argv.slice(2);
  if (
    (suite !== "host" && suite !== "client") ||
    rawSpec === undefined ||
    extra.length > 0
  ) {
    throw new Error(
      "Usage: node scripts/ci-test-shard.mjs <host|client> <index>/<total>",
    );
  }
  const spec = parseShardSpec(rawSpec);
  const repoRoot = resolve(import.meta.dirname, "..");
  const outcome =
    suite === "host"
      ? await runHostShard(spec, repoRoot)
      : await runClientShard(spec, repoRoot);
  if (outcome.signal !== null) {
    process.kill(process.pid, outcome.signal);
    return;
  }
  process.exit(outcome.code ?? 1);
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((error) => {
    console.error(`ci-test-shard: ${error.message}`);
    process.exit(1);
  });
}
