#!/usr/bin/env node
/*
 * pnpm as the upgrade tests would have it (`apps/host/test/upgrade-lab.ts` puts it first on the
 * PATH): it answers the four ways the update asks of pnpm, and writes what it did to
 * `<YUKI_LAB>/pnpm.log`, a JSON line for each call.
 *
 * - `install --frozen-lockfile`: ends at once, unless the lab holds a file `fail-install` (it
 *   fails) or `hold-install` (it waits until that file is gone).
 * - `exec node ../../scripts/nsh.mjs package …` (the web client): writes a page into the
 *   `--out` directory it was given; `fail-build` makes it fail.
 * - `exec node scripts/remote.mjs build --out …`: writes the program's three files there.
 * - `run serve --version` (the new host's dry run): prints a version.
 * - `run serve …` (a real start): runs the host's entry with tsx's hooks, as tsx's wrapper gives
 *   them, unless the commit checked out is named in `exit-at-start` (it ends at once, as a
 *   commit that cannot start would) or in `die-after-ready` (it is killed two seconds in: a
 *   host that comes up and does not hold); `fail-dry-run` fails the dry run. Two more name a
 *   commit too: `wrong-checkout` starts the host from the lab's second clone
 *   (`YUKI_LAB_OTHER`), as a host that is up and is not the commit asked for; `ghost-pnpm`
 *   makes this stand-in a pnpm that is a script (Corepack's `bin/pnpm.mjs`, which runs the real
 *   one under `spawnSync`): it ends a moment after a term, and at a hang-up, without a word to
 *   the host, and hears no interrupt at all.
 *
 * A file of these names commits; `*` in one names every commit. Each host started is written to
 * `<YUKI_LAB>/hosts.log`: its pid and the data directory it was told, on a line.
 *
 * The entry it runs is `YUKI_LAB_ENTRY` (the real one of the worktree), with tsx's hooks from
 * `YUKI_LAB_TSX` (the worktree's `apps/host/node_modules/tsx/dist`).
 */
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve as absolutePath } from "node:path";
import process from "node:process";

const lab = process.env.YUKI_LAB;
if (lab === undefined) {
  console.error("fake pnpm: YUKI_LAB is not set");
  process.exit(2);
}
const args = process.argv.slice(2);
const cwd = process.cwd();
const checkout = process.env.YUKI_CHECKOUT ?? join(lab, "checkout");
let head = "";
try {
  head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: checkout,
    encoding: "utf8",
  }).trim();
} catch {
  // No commit yet.
}
appendFileSync(
  join(lab, "pnpm.log"),
  `${JSON.stringify({ args, cwd, head })}\n`,
);
const named = (file) => {
  if (!existsSync(join(lab, file))) {
    return false;
  }
  const words = readFileSync(join(lab, file), "utf8").split(/\s+/u);
  return words.includes("*") || words.includes(head);
};

if (args[0] === "install") {
  if (named("fail-install")) {
    console.error(
      "ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with frozen-lockfile",
    );
    process.exit(1);
  }
  for (;;) {
    if (!existsSync(join(lab, "hold-install"))) {
      break;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  console.log("Lockfile is up to date, dependency tree already satisfied");
  process.exit(0);
}

if (args[0] === "exec") {
  if (named("fail-build")) {
    console.error("The build failed on purpose (fail-build)");
    process.exit(1);
  }
  const out = args.indexOf("--out");
  const dir = out === -1 ? join(cwd, "dist") : absolutePath(cwd, args[out + 1]);
  mkdirSync(dir, { recursive: true });
  if (args.includes("package")) {
    mkdirSync(join(dir, "Yuki"), { recursive: true });
    writeFileSync(
      join(dir, "Yuki", "index.html"),
      `<!doctype html><title>Yuki</title><!-- built for ${head.slice(0, 7)} -->\n`,
    );
    console.log(`packaged the web client into ${dir}`);
  } else {
    writeFileSync(
      join(dir, "yuki-remote.cjs"),
      `// yuki-remote ${head.slice(0, 7)}\n`,
    );
    writeFileSync(
      join(dir, "yuki-remote-relay.cjs"),
      `// relay ${head.slice(0, 7)}\n`,
    );
    writeFileSync(
      join(dir, "yuki-remote.meta.json"),
      `${JSON.stringify({
        file: join("apps", "remote", "dist", "yuki-remote.cjs"),
        sha256: head,
        relay: {
          file: join("apps", "remote", "dist", "yuki-remote-relay.cjs"),
          sha256: head,
        },
      })}\n`,
    );
    console.log(`built the remote program into ${dir}`);
  }
  process.exit(0);
}

if (args[0] === "run" && args[1] === "serve") {
  const rest = args.slice(2);
  if (rest.includes("--version") || rest.includes("-v")) {
    // The new host's dry run: it loads, or (`fail-dry-run`) the new commit does not.
    if (named("fail-dry-run")) {
      console.error("SyntaxError: the new code does not load (fail-dry-run)");
      process.exit(1);
    }
    console.log("0.1.0");
    process.exit(0);
  }
  if (named("exit-at-start")) {
    console.error("this commit cannot start (exit-at-start)");
    process.exit(1);
  }
  const entry = process.env.YUKI_LAB_ENTRY;
  const tsx = process.env.YUKI_LAB_TSX;
  // A host that is not the commit asked for: one from the lab's second clone.
  const checkoutAt = rest.indexOf("--checkout");
  if (named("wrong-checkout") && checkoutAt !== -1) {
    rest[checkoutAt + 1] = process.env.YUKI_LAB_OTHER;
  }
  const dataDir = rest[rest.indexOf("--data-dir") + 1] ?? "";
  const host = spawn(
    process.execPath,
    [
      "--require",
      join(tsx, "preflight.cjs"),
      "--import",
      `file://${join(tsx, "loader.mjs")}`,
      entry,
      ...rest,
    ],
    { stdio: "inherit" },
  );
  appendFileSync(join(lab, "hosts.log"), `${host.pid ?? "?"} ${dataDir}\n`);
  // A stop is the host's: pnpm hands it on, and waits for the host as it would after a start.
  // One that is a script does neither: it is ended by the signal itself, the host left running.
  if (named("ghost-pnpm")) {
    process.on("SIGINT", () => undefined);
    process.on("SIGTERM", () => {
      setTimeout(() => process.exit(143), 100);
    });
    process.on("SIGHUP", () => process.exit(129));
  } else {
    for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.on(name, () => {
        host.kill(name);
      });
    }
  }
  if (named("die-after-ready")) {
    const statusFile = join(dataDir, "upgrade-status.json");
    const waitVerifying = setInterval(() => {
      if (host.exitCode !== null || host.signalCode !== null) {
        clearInterval(waitVerifying);
        return;
      }
      try {
        const current = JSON.parse(readFileSync(statusFile, "utf8"));
        if (current?.phase !== "verifying") {
          return;
        }
      } catch {
        return;
      }
      clearInterval(waitVerifying);
      setTimeout(() => {
        rmSync(join(lab, "die-after-ready"), { force: true });
        host.kill("SIGKILL");
      }, 250).unref();
    }, 50);
    waitVerifying.unref();
  }
  host.once("exit", (code, signal) =>
    process.exit(code ?? (signal === null ? 1 : 128)),
  );
  host.once("error", (error) => {
    console.error(error.message);
    process.exit(1);
  });
  await new Promise(() => {});
}

console.error(`fake pnpm: not told how to answer ${JSON.stringify(args)}`);
process.exit(2);
