/*
 * A checkout for the tests of the update, in a directory of the test's: a branch with an
 * upstream (a bare repository beside it), a stand-in for pnpm (`fixtures/fake-pnpm.mjs`, first
 * on the PATH), and the environment a host of the test is started with.
 *
 * The host itself is the worktree's own entry, told by `--checkout` to keep its eye on this
 * directory instead of the working tree it runs from: so an update moves files of the test's,
 * never the worktree's.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Lab {
  dir: string;
  /** The working tree an update moves. */
  checkout: string;
  /** The bare repository its branch's upstream is. */
  remote: string;
  /** Where the stand-in for pnpm is, first on the PATH. */
  bin: string;
  /** What a host of the test is started with. */
  env: NodeJS.ProcessEnv;
  git(...args: string[]): string;
  head(): string;
  /** A commit in the checkout of the files given. */
  commit(files: Record<string, string>, subject: string): string;
  /** A commit on the upstream alone, made in a second clone and pushed: the checkout does not get it. */
  publish(files: Record<string, string>, subject: string): string;
  /** Names a commit (`undefined`: the one checked out; `*`: every commit) in a file the stand-in reads. */
  mark(file: string, commit?: string | "*"): void;
  unmark(file: string): void;
  /** Puts the second clone on a commit of the test's: what a host started from there (`wrong-checkout`) says it runs. */
  elsewhere(commit: string): void;
  /** What the stand-in was asked so far. */
  calls(): { args: string[]; cwd: string; head: string }[];
  /** The hosts the stand-in started: each with the data directory it was told. */
  hosts(): { pid: number; dataDir: string }[];
  remove(): void;
}

const GIT_ID = [
  "-c",
  "user.name=A test",
  "-c",
  "user.email=test@example.invalid",
];

export function lab(): Lab {
  const dir = mkdtempSync(join(tmpdir(), "yuki-upgrade-lab-"));
  const remote = join(dir, "remote.git");
  const checkout = join(dir, "checkout");
  const other = join(dir, "other");
  const bin = join(dir, "bin");
  execFileSync("git", ["init", "--quiet", "--bare", remote]);
  execFileSync("git", ["clone", "--quiet", remote, checkout]);
  execFileSync("git", ["clone", "--quiet", remote, other]);
  mkdirSync(bin);
  const fake = join(import.meta.dirname, "fixtures", "fake-pnpm.mjs");
  writeFileSync(
    join(bin, "pnpm"),
    `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`,
  );
  chmodSync(join(bin, "pnpm"), 0o755);
  const git = (...args: string[]): string =>
    execFileSync("git", args, {
      cwd: checkout,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const make = (
    where: string,
    files: Record<string, string>,
    subject: string,
  ): string => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(where, path, ".."), { recursive: true });
      writeFileSync(join(where, path), text);
    }
    const run = (...args: string[]): string =>
      execFileSync("git", args, {
        cwd: where,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    run("add", "-A");
    run(...GIT_ID, "commit", "--quiet", "-m", subject);
    return run("rev-parse", "HEAD");
  };
  const runIn = (where: string, ...args: string[]): string =>
    execFileSync("git", args, {
      cwd: where,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const push = (where: string): void => {
    execFileSync("git", ["push", "--quiet", "origin", "lab"], {
      cwd: where,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  };
  git("checkout", "--quiet", "-b", "lab");
  // The three places the update runs a program in (`apps/client`, `apps/remote`, `apps/host`)
  // are there, as files of the first commit.
  make(
    checkout,
    {
      "README.md": "the checkout a test updates\n",
      "apps/client/keep.txt": "where the web client is built\n",
      "apps/remote/keep.txt": "where the remote program is built\n",
      "apps/host/keep.txt": "where the new host's dry run is run\n",
    },
    "the first commit",
  );
  push(checkout);
  git("branch", "--quiet", "--set-upstream-to=origin/lab", "lab");
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.npm_execpath;
  for (const name of Object.keys(env))
    if (name.startsWith("YUKI_SUPERVISOR")) delete env[name];
  const hostDir = join(import.meta.dirname, "..");
  Object.assign(env, {
    HOME: dir,
    PATH: `${bin}${env.PATH === undefined ? "" : `:${env.PATH}`}`,
    YUKI_LAB: dir,
    YUKI_CHECKOUT: checkout,
    YUKI_LAB_OTHER: other,
    YUKI_PNPM: join(bin, "pnpm"),
    YUKI_LAB_ENTRY: join(hostDir, "src", "main.ts"),
    YUKI_LAB_TSX: join(hostDir, "node_modules", "tsx", "dist"),
  });
  const marks = (file: string): string[] =>
    exists(join(dir, file))
      ? readFileSync(join(dir, file), "utf8")
          .split(/\s+/)
          .filter((word) => word !== "")
      : [];
  const exists = (path: string): boolean => {
    try {
      readFileSync(path);
      return true;
    } catch {
      return false;
    }
  };
  return {
    dir,
    checkout,
    remote,
    bin,
    env,
    git,
    head: () => git("rev-parse", "HEAD"),
    commit: (files, subject) => make(checkout, files, subject),
    publish: (files, subject) => {
      // As a person on another machine: up to date with the upstream, then a commit of their own.
      runIn(other, "fetch", "--quiet", "origin");
      runIn(other, "checkout", "--quiet", "-B", "lab", "origin/lab");
      const sha = make(other, files, subject);
      push(other);
      return sha;
    },
    mark: (file, commit) =>
      writeFileSync(join(dir, file), `${commit ?? git("rev-parse", "HEAD")}\n`),
    unmark: (file) => rmSync(join(dir, file), { force: true }),
    elsewhere: (commit) =>
      runIn(other, "checkout", "--quiet", "--detach", commit),
    calls: () => {
      try {
        return readFileSync(join(dir, "pnpm.log"), "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map(
            (line) =>
              JSON.parse(line) as { args: string[]; cwd: string; head: string },
          );
      } catch {
        return [];
      }
    },
    hosts: () => {
      try {
        return readFileSync(join(dir, "hosts.log"), "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => {
            const [pid, ...parts] = line.split(" ");
            return { pid: Number(pid), dataDir: parts.join(" ") };
          });
      } catch {
        return [];
      }
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** What the stand-in was asked for, without the flags: `install`, `package`, `remote`, `version`, `start`. */
export function kindsOf(
  calls: readonly { args: readonly string[] }[],
): string[] {
  return calls.map(({ args }) => {
    if (args[0] === "install") return "install";
    if (args[0] === "exec")
      return args.includes("package") ? "package" : "remote";
    if (args[0] === "run")
      return args.includes("--version") ? "version" : "start";
    return args[0] ?? "?";
  });
}
