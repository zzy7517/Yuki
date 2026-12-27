#!/usr/bin/env node
/**
 * Run TLC over the state machine models: node tools/tla/run.mjs [--only Name] [--verbose]
 *
 * A machine with no JVM installs one itself. Neither the JDK nor tla2tools.jar is committed: both
 * are pinned here by version, URL, size and sha256, fetched once into `.tools/tla/` (gitignored),
 * checked before anything is run from them, and reused after that. The JDK is unpacked, not
 * installed system-wide, so nothing needs root and nothing is left on the PATH.
 *
 * Every `.tla` beside this file is a model of one implicit state machine in the code; its `.cfg`
 * lists the invariants and the temporal property TLC checks. `-coverage` prints, for every action,
 * the number of states and transitions it produced: an action listed as `0:0` never fired in any
 * reachable behaviour, which is what "this transition cannot happen" means, mechanically.
 *
 * Exit codes: 0 every model checked clean; 1 a model failed or a toolchain piece did not match its
 * pinned digest.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

/** TLC: the model checker itself, one jar with no dependency of its own. */
const TLA = {
  version: "1.8.0",
  url: "https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar",
  sha256: "23fd7a13617b05a86f2ed3de0d86776968fa1f4096bbff2f5db98190728d091d",
  bytes: 4_514_955,
  file: "tla2tools.jar",
};

/**
 * TLC needs a JVM and there is none on a machine this is first run on. Temurin 21 linux x64,
 * from Adoptium: unpacked in place, `bin/java` run from there.
 */
const JDK = {
  version: "21.0.13.1+2",
  url: "https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_x64_linux_hotspot_21.0.13.1_2.tar.gz",
  sha256: "bb8a93f9ae6e7a693b2b721e85dbeff26ae1a77447985a8d7afcdd9c7cf6222e",
  archive: "OpenJDK21U-jdk_x64_linux_hotspot_21.0.13.1_2.tar.gz",
  dir: "jdk-21.0.13.1+2",
};

const here = import.meta.dirname;
const root = resolve(here, "..", "..");
const cache = join(root, ".tools", "tla");
/** `--only `<module>`: check one model, while writing it. */
const only = argValue("--only");
const verbose = process.argv.includes("--verbose");

function argValue(flag) {
  const at = process.argv.indexOf(flag);
  return at === -1 ? undefined : process.argv[at + 1];
}

function digest(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** Fetch `url` to `to`, once. A half-written file is tmp first, so a killed run leaves no stub. */
async function download(url, to) {
  const tmp = `${to}.part`;
  console.log(`  fetching ${url}`);
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`${url}: ${response.status} ${response.statusText}`);
  }
  const chunks = [];
  for await (const chunk of response.body) {
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  writeFileSync(tmp, bytes);
  renameSync(tmp, to);
}

async function ensureTla() {
  const jar = join(cache, TLA.file);
  if (existsSync(jar)) {
    const sum = digest(jar);
    if (sum === TLA.sha256) {
      return jar;
    }
    console.log(
      `  ${TLA.file} is not the pinned one (${sum}); fetching it again`,
    );
    rmSync(jar, { force: true });
  }
  await download(TLA.url, jar);
  const sum = digest(jar);
  if (sum !== TLA.sha256) {
    throw new Error(`${TLA.file} is ${sum}, not the pinned ${TLA.sha256}`);
  }
  const size = statSync(jar).size;
  if (size !== TLA.bytes) {
    throw new Error(
      `${TLA.file} is ${size} bytes, not the pinned ${TLA.bytes}`,
    );
  }
  return jar;
}

async function ensureJava() {
  const java = join(cache, JDK.dir, "bin", "java");
  try {
    accessSync(java, constants.X_OK);
    if (spawnSync(java, ["-version"], { stdio: "ignore" }).status === 0) {
      return java;
    }
  } catch {
    // Not there yet: fetched below.
  }
  const archive = join(cache, JDK.archive);
  if (existsSync(archive) && digest(archive) !== JDK.sha256) {
    rmSync(archive, { force: true });
  }
  if (!existsSync(archive)) {
    await download(JDK.url, archive);
  }
  const sum = digest(archive);
  if (sum !== JDK.sha256) {
    throw new Error(`${JDK.archive} is ${sum}, not the pinned ${JDK.sha256}`);
  }
  console.log(`  unpacking ${JDK.archive}`);
  const tar = spawnSync("tar", ["xzf", archive, "-C", cache], {
    stdio: "inherit",
  });
  if (tar.status !== 0) {
    throw new Error(`tar could not unpack ${archive}`);
  }
  if (!existsSync(java)) {
    throw new Error(`unpacked, but no ${java}`);
  }
  return java;
}

/**
 * The models: every `.tla` here with a `.cfg` beside it. TLC writes its own trace files into this
 * directory when it finds a counter-example (`*_TTrace_<n>.tla`); they have no configuration, so
 * asking for the pair is what tells a model from a leftover.
 */
function models() {
  return readdirSync(here)
    .filter((name) => name.endsWith(".tla"))
    .map((name) => name.slice(0, -".tla".length))
    .filter((name) => existsSync(join(here, `${name}.cfg`)))
    .sort();
}

/** The names a `.cfg` asks for: what TLC proves, listed back when it passes. */
function configNames(cfg, keyword) {
  const text = readFileSync(cfg, "utf8");
  const names = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(keyword)) {
      continue;
    }
    const rest = trimmed.slice(keyword.length).trim();
    if (rest !== "") {
      names.push(rest);
    }
  }
  return names;
}

/**
 * One action's coverage line, as TLC prints it: `<Name line 12, col 1 to ... of module M>: 3:7`
 * is states:transitions. Only the top level is read: a subexpression never firing says nothing.
 */
function coverage(stdout) {
  const found = new Map();
  const pattern =
    /^<([A-Za-z_][A-Za-z0-9_]*)\s+line[^>]*>:\s*(\d+):(\d+)\s*$/gmu;
  for (const match of stdout.matchAll(pattern)) {
    const [, name, states, transitions] = match;
    found.set(name, {
      states: Number(states),
      transitions: Number(transitions),
    });
  }
  return found;
}

async function check(java, jar, name) {
  const cfg = join(here, `${name}.cfg`);
  const tla = join(here, `${name}.tla`);
  const meta = join(cache, "states", name);
  rmSync(meta, { recursive: true, force: true });
  mkdirSync(meta, { recursive: true });
  const run = spawnSync(
    java,
    [
      "-XX:+UseParallelGC",
      "-cp",
      jar,
      "tlc2.TLC",
      "-config",
      cfg,
      "-coverage",
      "1",
      "-workers",
      "auto",
      "-metadir",
      meta,
      tla,
    ],
    { cwd: here, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const out = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  // TLC drops a trace artifact beside the spec when it finds a counter-example. It is not a
  // source, and `.gitignore` here covers it, but a clean checkout should stay clean anyway.
  for (const leftover of readdirSync(here)) {
    if (leftover.includes("_TTrace_")) {
      rmSync(join(here, leftover), { force: true });
    }
  }
  const failed =
    run.status !== 0 ||
    /^(Error|Fatal error)/mu.test(out) ||
    /is violated/mu.test(out) ||
    /Deadlock reached/mu.test(out);
  const states = /(\d+) states generated, (\d+) distinct states found/u.exec(
    out,
  );
  const invariants = configNames(cfg, "INVARIANT");
  const properties = configNames(cfg, "PROPERTY");
  const reached = coverage(out);
  const still = [...reached.entries()].filter(
    ([, n]) => n.states === 0 && n.transitions === 0,
  );
  return {
    name,
    failed,
    out,
    distinct: states === null ? "?" : states[2],
    generated: states === null ? "?" : states[1],
    invariants,
    properties,
    still: still.map(([action]) => action),
    reached: reached.size,
  };
}

async function main() {
  console.log(`TLA+ models in ${here}`);
  mkdirSync(cache, { recursive: true });
  const jar = await ensureTla();
  const java = await ensureJava();
  const version = spawnSync(java, ["-version"], { encoding: "utf8" });
  console.log(
    `  ${(version.stderr ?? version.stdout ?? "").split("\n")[0]} · TLC ${TLA.version}`,
  );

  const names = models().filter((name) => only === undefined || name === only);
  if (names.length === 0) {
    throw new Error(`no model named ${only}`);
  }
  const results = [];
  for (const name of names) {
    process.stdout.write(`checking ${name}… `);
    const result = await check(java, jar, name);
    results.push(result);
    console.log(
      result.failed
        ? "FAILED"
        : `ok (${result.distinct} states, ${result.invariants.length} invariants, ${result.properties.length} properties)`,
    );
    if (result.failed || verbose) {
      const lines = result.out.split("\n");
      const at = lines.findIndex((line) => /^(Error|Fatal error)/u.test(line));
      const from =
        at === -1 ? Math.max(0, lines.length - 12) : Math.max(0, at - 3);
      console.log(
        lines
          .slice(from, at === -1 ? lines.length : at + 26)
          .map((line) => `    ${line}`)
          .join("\n"),
      );
    }
    if (result.still.length > 0) {
      console.log(`    never fired: ${result.still.join(", ")}`);
    }
  }

  const bad = results.filter((result) => result.failed);
  console.log(
    `\n${results.length - bad.length}/${results.length} models checked clean`,
  );
  if (bad.length > 0) {
    console.log(`failed: ${bad.map((result) => result.name).join(", ")}`);
    return 1;
  }
  // What the models say is unreachable, gathered: an action `0:0` in every behaviour.
  const never = results.flatMap((result) =>
    result.still.map((action) => `${result.name}.${action}`),
  );
  if (never.length > 0) {
    console.log(`actions no reachable behaviour uses (${never.length}):`);
    for (const one of never) {
      console.log(`  ${one}`);
    }
  }
  return 0;
}

process.exitCode = await main();
