#!/usr/bin/env node
/**
 * TLA-ts over the repository's own TypeScript:
 *
 *   node tools/tla-ts/run.mjs models <name>... | --all     the `models/*.tla.ts` checks, one at a time
 *   node tools/tla-ts/run.mjs replay <name>... | --all     the replay scripts under `replay/`, one at a time
 *   node tools/tla-ts/run.mjs list                         every name, what it checks, its result at the baseline
 *
 * with `--verbose` for a passing check's output too, `--expect-clean` to fail while a finding is left,
 * and `--max-seconds <n>` (default 900) for one check's ceiling.
 *
 * Both kinds of check stand behind docs/tla-ts-findings.md, and a `v<N>-…` name is the check for
 * finding V<N> there: it breaks until that finding is fixed and passes after.
 *
 * - A model imports the real module and lets the checker (the npm package `tla`, TypeScript transpiled
 *   to TLA+ and searched exhaustively within the bounds written into the model) look for a state where
 *   an invariant fails. A pass says the listed invariants hold within those bounds and nowhere else.
 * - A replay drives the real code through one fixed sequence under plain Node and prints what happened.
 *   It is for the modules the checker cannot load (they depend on Node builtins or on packages), and it
 *   shows that the code has no guard against the sequence, not how often the sequence happens.
 *
 * A machine with no checker installs one itself. Nothing is committed: the three npm packages the
 * checker is made of are pinned here by version, URL, size and sha512, fetched once into
 * `.tools/tla-ts/` (gitignored), checked before anything is run from them, and reused after that.
 *
 * Three modules cannot be loaded where they are, so their copies are rebuilt into `.scratch/`
 * (gitignored) from the current source before every run. A copy is never edited by hand: everything
 * that makes it differ from the original is written in this file, and the run stops when the original
 * has moved so that a copy can no longer be made as described.
 *
 * Exit codes: 0 every selected check ran and, with `--expect-clean`, none is left with a finding;
 * 1 a check did not run, did not finish, or (with `--expect-clean`) still shows its finding; 2 nothing
 * was run. A violated invariant is otherwise reported, not counted as a failure.
 */
import { stripTypeScriptTypes } from "node:module";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import process from "node:process";

/**
 * The checker reads `Intl.DurationFormat`, which Node 22 does not have: it crashes there. The
 * repository pins a newer Node (package.json `devEngines`); pnpm's download of it is used when the
 * `node` on the PATH is older, as is the one `YUKI_TLA_TS_NODE` names.
 */
const MIN_NODE_MAJOR = 24;

/** The checker: three npm packages, installed under the names Node resolves them by. */
const PACKAGES = [
  {
    name: "tla",
    version: "0.0.24",
    url: "https://registry.npmjs.org/tla/-/tla-0.0.24.tgz",
    sha512:
      "s02uOpbVp5R1N9en4KEKn+vpHTewPT5D1Ik/lwcE/l7OZkUYPYjw5Y4h+zY4bjoKi8QlYiGaV7EtmV3nblLx9A==",
    bytes: 14_957_603,
    dir: "tla",
  },
  {
    name: "@typescript/typescript6",
    version: "6.0.2",
    url: "https://registry.npmjs.org/@typescript/typescript6/-/typescript6-6.0.2.tgz",
    sha512:
      "mbCddXd+jm7hfx7w2YU64/Av4/NqqeG3GoRZgxPcgoTxYjhrcfJRw9ULch71SS4G+Q3bOXFhRvPqjguN0Hyp5w==",
    bytes: 4154,
    dir: "@typescript/typescript6",
  },
  {
    // What `@typescript/typescript6` requires, under its alias `@typescript/old`.
    name: "typescript",
    version: "6.0.3",
    url: "https://registry.npmjs.org/typescript/-/typescript-6.0.3.tgz",
    sha512:
      "y2TvuxSZPDyQakkFRPZHKFm+KKVqIisdg9/CZwm9ftvKXLP8NRWj38/ODjNbr43SsoXqNuAisEf1GdCxqWcdBw==",
    bytes: 4_515_854,
    dir: "@typescript/old",
  },
];

/** Node's `Buffer.byteLength(text, "utf8")`, which the checker's realm leaves out. */
const UTF8_LENGTH = `/** Stand-in for Node's \`Buffer.byteLength(text, "utf8")\`, which the checker's realm leaves out: the UTF-8 length of the string. */
function utf8ByteLength(text: string, _encoding: "utf8"): number {
  let total = 0;
  for (const char of text) {
    const point = char.codePointAt(0) ?? 0;
    total += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
  }
  return total;
}`;

/**
 * The copies in `.scratch/`, and what makes each differ from its original (`from`, relative to the
 * repository root). Every `find` must be in the original at least
 * once, and is replaced wherever it is.
 */
const COPIES = [
  {
    why: "apps/client/tsconfig.json extends a generated file a fresh checkout does not have",
    files: [
      {
        from: "apps/client/src/pages/chat/stick-to-bottom.ts",
        to: "client/stick-to-bottom.ts",
      },
    ],
  },
  {
    why: "the file weighs text with `Buffer.byteLength`, which the checker's realm leaves out",
    files: [
      { from: "apps/host/src/redact.ts", to: "native/redact.ts" },
      { from: "packages/host-core/src/text.ts", to: "native/text.ts" },
      {
        from: "apps/host/src/sessions/native-child-steps.ts",
        to: "native/native-child-steps.ts",
        edits: [
          { find: 'from "../redact";', replace: 'from "./redact.ts";' },
          {
            find: "function utf8Bytes(value: unknown): number {",
            replace: `${UTF8_LENGTH}\n\nfunction utf8Bytes(value: unknown): number {`,
          },
          { find: "Buffer.byteLength(", replace: "utf8ByteLength(" },
        ],
        // A use the edits did not reach would be one the checker cannot run.
        noneLeft: /\bBuffer\b/u,
      },
      {
        from: "apps/host/src/sessions/native-children.ts",
        to: "native/native-children.ts",
        edits: [
          { find: 'from "../redact";', replace: 'from "./redact.ts";' },
          {
            find: 'from "@yuki/host-core/text";',
            replace: 'from "./text.ts";',
          },
          {
            find: 'from "./native-child-steps";',
            replace: 'from "./native-child-steps.ts";',
          },
        ],
        noneLeft: /\bBuffer\b/u,
      },
    ],
  },
  {
    why: "The wire entry point imports node:crypto. Load the same argument readers directly, erasing conditional types the checker cannot parse.",
    files: [
      {
        from: "apps/host/src/plugins/manager.ts",
        to: "plugins/manager.ts",
        edits: [
          {
            find: 'import { Args, Refusal } from "@yuki/host-core/wire";',
            replace:
              'import { Args } from "./args.ts";\nimport { RefusalError as Refusal } from "./refusal.ts";',
          },
        ],
      },
      {
        from: "packages/host-core/src/refusal.ts",
        to: "plugins/refusal.ts",
        stripTypes: true,
      },
      {
        from: "packages/host-core/src/args.ts",
        to: "plugins/args.ts",
        edits: [{ find: 'from "@yuki/json";', replace: 'from "./json.ts";' }],
        stripTypes: true,
      },
      {
        from: "packages/json/src/index.ts",
        to: "plugins/json.ts",
        stripTypes: true,
      },
    ],
  },
];

/**
 * The models. `finding` is the entry of docs/tla-ts-findings.md a model exists to reproduce, and
 * `baseline` is what the checker said at that document's baseline; `args` goes to the checker.
 */
const MODELS = [
  {
    name: "ring",
    checks: "RingBuffer (packages/browser-engine/src/ring-buffer.ts)",
    baseline: "pass, 43 states",
  },
  {
    name: "pipe-connection",
    checks:
      "one connection over the real createWire (packages/host-core/src/pipe)",
    baseline: "pass, 1200 states",
  },
  {
    name: "pipe-wire-pacing",
    checks: "createWire: the frame budget and its timers",
    args: ["-lncheck", "final"],
    baseline: "pass, 95 states",
  },
  {
    name: "pipe-wire-state",
    checks: "createWire: state snapshots and patches",
    args: ["-lncheck", "final"],
    baseline: "pass, 129 states",
  },
  {
    name: "pipe-wire-drop",
    checks: "createWire: a socket that goes away",
    args: ["-lncheck", "final"],
    baseline: "pass, 150 states",
  },
  {
    name: "pipe-wire-taken",
    checks: "createWire: a target's state taken away and put back",
    args: ["-lncheck", "final"],
    baseline: "pass, 156 states",
  },
  {
    name: "pipe-wire-direct",
    checks: "createWire: eventTo, an event for one socket",
    args: ["-lncheck", "final"],
    baseline: "pass, 1135 states",
  },
  {
    name: "v1-pipe-filter-events",
    checks: "a subscribe whose filter is not a string: the events that follow",
    finding: "V1",
    baseline: "violates eventsKeepFlowing, 17 states",
  },
  {
    name: "v1-pipe-filter-reply",
    checks:
      "a subscribe whose filter is not a string: the frame it is answered with",
    finding: "V1",
    baseline: "violates oddFrameIsAnErrorFrame, 3 states",
  },
  {
    name: "steer-gate",
    checks:
      "Running, the steer gate of one turn (apps/host/src/conversations/execution.ts)",
    baseline: "pass, 947 states",
  },
  {
    name: "cdp",
    checks: "CdpConnection and CdpSession (packages/browser-engine/src)",
    baseline: "pass, 6862 states",
  },
  {
    name: "screencast",
    checks:
      "ScreencastController (packages/browser-engine/src/screencast.ts); its settle step is left out",
    baseline: "pass, 18,607 states",
  },
  {
    name: "plugins",
    checks:
      "HostPluginManager (apps/host/src/plugins/manager.ts), up to four calls",
    baseline: "pass, 4688 states",
  },
  {
    name: "v2-native-children-budget",
    checks:
      "NativeChildren: the serialized steps payload stays within its budget",
    finding: "V2",
    baseline: "violates payloadWithinBudget, 44 states",
  },
  {
    name: "bug-review-gate",
    checks:
      "Bug Review workspace exclusion, bounded repair, tool scope, restoration, steer and stop",
    baseline: "pass, 153 states",
  },
  {
    name: "native-children-rules",
    checks:
      "NativeChildren: the rules beside the budget (dropped text is declared)",
    baseline: "pass, 899 states",
  },
  {
    name: "v3-stick-to-bottom-first-event",
    checks: "the chat timeline's first scroll event after start or reset",
    finding: "V3",
    baseline: "violates growthBeforeTheFirstScrollEventSticks, 7 states",
  },
  {
    name: "stick-to-bottom-geometry",
    checks:
      "the chat timeline's stick-to-bottom machine: growth, shrink, scrolling",
    baseline: "pass, 12,620 states",
  },
  {
    name: "stick-to-bottom-callbacks",
    checks:
      "the chat timeline's stick-to-bottom machine: everything the page does to it",
    baseline: "pass, 8568 states",
  },
];

/**
 * The replays. `reproduces` matches the script's output while the finding is still there; it is
 * written against what the script prints at its decisive step. A script with none is a reference run.
 */
const REPLAYS = [
  {
    name: "v1-pipe-filter",
    finding: "V1",
    reproduces: /emit threw: TypeError/u,
  },
  {
    name: "v2-native-children-budget",
    finding: "V2",
    reproduces: /OVER BUDGET by/u,
  },
  {
    name: "v4-stuck-agent-control",
    finding: "V4",
    reproduces:
      /\(4\) after the node rejected the takeover\s+list\(\) -> \[tab-1: control=agent label=Worker/u,
  },
  {
    name: "v5-tab-cap-race",
    finding: "V5",
    reproduces: /\(3\) after both settled\s+list\(\) -> 2 tab\(s\)/u,
  },
  {
    name: "v6-duplicate-tab-id",
    finding: "V6",
    reproduces:
      /\(2\) after the second open was refused\s+host table: [^\n]*\n\s+daemon really has open:\s+\["tab-1\(https:\/\/a\.test\)","tab-1\(https:\/\/b\.test\)"\]/u,
  },
  {
    name: "v7-context-release",
    finding: "V7",
    reproduces:
      /disposeBrowserContext = \["ctx_1"\]\n\s+sibling A: registered = true isDisposed = false/u,
  },
  {
    name: "v8-navigate-dead-tab",
    finding: "V8",
    reproduces: /after tab\.dispose\(\): navigate\(\) resolved/u,
  },
  {
    name: "v9-stale-sweep",
    finding: "V9",
    reproduces:
      /B now: viewerCount=1[^\n]*\n\s*sweepIdleTabs\(\) returned: \["A","B"\]/u,
  },
  {
    name: "v10-untracked-live-tab",
    finding: "V10",
    reproduces:
      /4 closeAll finished: hasTab\(t2\) = false \| hasLiveTabs\(\) = false/u,
  },
  {
    name: "v11-grandchild-popup",
    finding: "V11",
    reproduces:
      /any command mentioning grandchild_1: false\n\s+closeTarget calls so far: \[\]/u,
  },
  {
    name: "v12-early-waiter",
    finding: "V12",
    reproduces:
      /after the stale loadEventFired: navigate\(\) resolved after 0ms/u,
  },
  {
    name: "v13-stale-select-popup",
    finding: "V13",
    reproduces:
      /=== emulation: answer ===[\s\S]*?popups emitted after navigation # 1 = 1/u,
  },
  {
    name: "v14-ssh-rename",
    finding: "V14",
    reproduces:
      /2\. after rename \+ onChange\s+host table: \[\]\n\s+daemon still has open:\s+\["tab-1","tab-2"\]/u,
  },
  {
    name: "v15-label-shadow",
    finding: "V15",
    reproduces:
      /=== B\.[^\n]*\n[\s\S]*?open\(\{ node: "MacBook-Pro-96" \}\) -> resolved "tab desk-tab-1 on node desktop-1/u,
  },
  {
    name: "v16-state-revision-key",
    finding: "V16",
    reproduces:
      /\(2\) tick T1 again \(same millisecond\): title -> "Title 2"\n\s+wire -> socket 1: \[[^\]\n]*\]\n\s+socket 1 holds:\s+section\.title=Title 1 /u,
  },
  // V17 was found by grep: the host-side sweep has no caller. This run only shows what the method does.
  { name: "v17-idle-sweep", finding: "V17", reproduces: null },
];

const here = import.meta.dirname;
const root = resolve(here, "..", "..");
const cache = join(root, ".tools", "tla-ts");
const scratch = join(here, ".scratch");
const modelsDir = join(here, "models");
const replayDir = join(here, "replay");
/** Replay scripts that are not a run of their own: the fakes the others share. */
const HELPERS = ["_fakes.mts", "helpers.mts"];

// Each replay's script, by its area: at the root, or with the host or engine fakes it imports.
for (const entry of REPLAYS) {
  entry.file = ["", "host-browser/", "browser-engine/"]
    .map((area) => `${area}${entry.name}.mts`)
    .find((file) => existsSync(join(replayDir, file)));
  if (entry.file === undefined) {
    throw new Error(
      `no script for the replay ${entry.name}: fix REPLAYS in run.mjs`,
    );
  }
}

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const verbose = flag("--verbose");
const expectClean = flag("--expect-clean");
const maxSeconds = numberAfter("--max-seconds") ?? 900;
const words = argv.filter(
  (word, at) => !word.startsWith("--") && argv[at - 1] !== "--max-seconds",
);

function numberAfter(name) {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : Number(argv[at + 1]);
}

/** The Node to run everything with: this one, or a new enough one if this is too old. */
function nodeToUse() {
  const major = (file) =>
    Number(
      (spawnSync(file, ["--version"], { encoding: "utf8" }).stdout ?? "")
        .trim()
        .slice(1)
        .split(".")[0],
    );
  if (major(process.execPath) >= MIN_NODE_MAJOR) {
    return process.execPath;
  }
  const candidates = [process.env.YUKI_TLA_TS_NODE].filter(Boolean);
  const store = join(root, "node_modules", ".pnpm");
  if (existsSync(store)) {
    for (const entry of readdirSync(store))
      if (entry.startsWith("node@runtime+"))
        candidates.push(
          join(store, entry, "node_modules", "node", "bin", "node"),
        );
  }
  const found = candidates.find(
    (file) => existsSync(file) && major(file) >= MIN_NODE_MAJOR,
  );
  if (found === undefined) {
    throw new Error(
      `the checker needs Node ${MIN_NODE_MAJOR} or newer and this is ${process.version}: run it with the repository's Node, or name one in YUKI_TLA_TS_NODE`,
    );
  }
  return found;
}

const node = nodeToUse();
if (node !== process.execPath) {
  const again = spawnSync(node, [import.meta.filename, ...argv], {
    stdio: "inherit",
  });
  process.exit(again.status ?? 1);
}

const sha512 = (file) =>
  createHash("sha512").update(readFileSync(file)).digest("base64");

/** Fetch `url` to `to`, once. A half-written file is `.part` first, so a killed run leaves no stub. */
async function download(url, to) {
  const part = `${to}.part`;
  console.log(`  fetching ${url}`);
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`${url}: ${response.status} ${response.statusText}`);
  }
  const chunks = [];
  for await (const chunk of response.body) {
    chunks.push(chunk);
  }
  writeFileSync(part, Buffer.concat(chunks));
  renameSync(part, to);
}

const archiveOf = (pkg) =>
  join(
    cache,
    `${pkg.name.replace(/^@/u, "").replaceAll("/", "-")}-${pkg.version}.tgz`,
  );
const stampOf = (pkg) =>
  join(cache, "verified", `${pkg.dir.replaceAll("/", "__")}.sha512`);

/** Whether `pkg` is installed as pinned, and was verified to be when it was fetched. */
function installed(pkg) {
  const manifest = join(cache, "node_modules", pkg.dir, "package.json");
  if (!existsSync(manifest) || !existsSync(stampOf(pkg))) {
    return false;
  }
  const { version } = JSON.parse(readFileSync(manifest, "utf8"));
  return (
    version === pkg.version && readFileSync(stampOf(pkg), "utf8") === pkg.sha512
  );
}

async function install(pkg) {
  const dest = join(cache, "node_modules", pkg.dir);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  const archive = archiveOf(pkg);
  if (existsSync(archive)) {
    rmSync(archive, { force: true });
  }
  await download(pkg.url, archive);
  const sum = sha512(archive);
  if (sum !== pkg.sha512) {
    throw new Error(`${basename(archive)} is ${sum}, not the pinned one`);
  }
  const size = statSync(archive).size;
  if (size !== pkg.bytes) {
    throw new Error(
      `${basename(archive)} is ${size} bytes, not the pinned ${pkg.bytes}`,
    );
  }
  console.log(`  unpacking ${basename(archive)}`);
  const tar = spawnSync(
    "tar",
    ["xzf", archive, "-C", dest, "--strip-components=1"],
    { stdio: "inherit" },
  );
  if (tar.error !== undefined || tar.status !== 0) {
    throw new Error(`tar could not unpack ${basename(archive)}`);
  }
  rmSync(archive);
  mkdirSync(join(cache, "verified"), { recursive: true });
  writeFileSync(stampOf(pkg), pkg.sha512);
}

/** The checker's entry point, installed as pinned first. */
async function cli() {
  for (const pkg of PACKAGES) {
    if (!installed(pkg)) {
      await install(pkg);
    }
  }
  return join(cache, "node_modules", "tla", "dist", "cli.js");
}

/** `text` with every `edit` applied; stops when an edit no longer describes the original. */
function edited(text, edits, file) {
  for (const { find, replace } of edits) {
    if (!text.includes(find)) {
      throw new Error(
        `${file}: "${find}" is no longer in it, so its copy for the checker cannot be made as COPIES in run.mjs describes: update COPIES`,
      );
    }
    text = text.replaceAll(find, replace);
  }
  return text;
}

/** Rebuild `.scratch/` from the current source. */
function rebuildScratch() {
  rmSync(scratch, { recursive: true, force: true });
  const made = [];
  for (const group of COPIES) {
    for (const copy of group.files) {
      const from = join(root, copy.from);
      const to = join(scratch, copy.to);
      mkdirSync(resolve(to, ".."), { recursive: true });
      let text = readFileSync(from, "utf8");
      if (copy.edits !== undefined) {
        text = edited(text, copy.edits, copy.from);
        if (copy.noneLeft?.test(text) === true)
          throw new Error(
            `${copy.from} still has what its copy for the checker replaces: update COPIES in run.mjs`,
          );
      }
      if (copy.stripTypes === true) {
        text = stripTypeScriptTypes(text);
      }
      writeFileSync(to, text);
      made.push(copy.to);
    }
  }
  return made;
}

/** Every model has its file. */
function checkRegistry() {
  const files = new Set(
    readdirSync(modelsDir).filter((f) => f.endsWith(".tla.ts")),
  );
  for (const entry of MODELS) {
    const file = `${entry.name}.tla.ts`;
    if (!files.delete(file)) {
      throw new Error(`models/${file} is not there: fix MODELS in run.mjs`);
    }
  }
  for (const left of files) {
    throw new Error(
      `models/${left} is not in MODELS in run.mjs: give it its entry`,
    );
  }
  // `recursive: true` lists paths relative to the directory it was given.
  const scripts = readdirSync(replayDir, { recursive: true })
    .filter((file) => file.endsWith(".mts"))
    .map(String)
    .filter((file) => !HELPERS.includes(basename(file)));
  const names = new Set(REPLAYS.map((entry) => entry.name));
  for (const script of scripts) {
    const name = basename(script, ".mts");
    if (
      !names.delete(name) ||
      REPLAYS.find((e) => e.name === name)?.file !== script
    ) {
      throw new Error(
        `replay/${script} does not match its entry in REPLAYS in run.mjs: give it its finding, its marker and its path`,
      );
    }
  }
  for (const left of names) {
    throw new Error(`replay/${left}.mts is not there: fix REPLAYS in run.mjs`);
  }
}

const model = (name) => {
  const found = MODELS.find((entry) => entry.name === name);
  if (found === undefined) {
    throw new Error(
      `no model named ${name}: ${MODELS.map((one) => one.name).join(", ")}`,
    );
  }
  return found;
};

const replay = (name) => {
  const found = REPLAYS.find((entry) => entry.name === name);
  if (found === undefined) {
    throw new Error(
      `no replay named ${name}: ${REPLAYS.map((one) => one.name).join(", ")}`,
    );
  }
  return found;
};

/** From the checker's first error to the end of the trace it prints for it. */
function excerpt(out) {
  const lines = out.split("\n");
  const at = lines.findIndex((line) => /^(Error|Tla\w*Error)/u.test(line));
  if (at === -1) {
    return lines.slice(-12);
  }
  const end = lines.findIndex(
    (line, index) => index > at && /^\d+ states generated/u.test(line),
  );
  return lines.slice(at, end === -1 ? at + 90 : end + 1);
}

const indent = (text) =>
  text
    .trimEnd()
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");

const seconds = (ms) => `${Math.round(ms / 1000)}s`;

function checkModel(entry, checker) {
  const started = Date.now();
  const run = spawnSync(
    node,
    [
      checker,
      join(modelsDir, `${entry.name}.tla.ts`),
      ...(entry.args ?? []),
      // More than one worker stops the checker with an error of its own on these models.
      "-workers",
      "1",
      "-noTE",
    ],
    {
      cwd: scratch,
      encoding: "utf8",
      timeout: maxSeconds * 1000,
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  const out = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  const violated = /Error: Invariant (\S+) is violated/u.exec(out);
  const states = /(\d+) states generated, (\d+) distinct states found/u.exec(
    out,
  );
  // An unfinished search is not a pass, whatever its last line says.
  const clean =
    run.signal === null &&
    run.status === 0 &&
    /Model checking completed\. No error has been found\./u.test(out);
  return {
    ...entry,
    verdict:
      run.signal !== null
        ? "unfinished"
        : clean
          ? "pass"
          : violated === null
            ? "error"
            : "violated",
    invariant: violated?.[1],
    distinct: states?.[2],
    took: seconds(Date.now() - started),
    status: run.status,
    out,
  };
}

function checkReplay(entry) {
  // The replays are TypeScript that imports the repository's packages by path: tsx runs them.
  const tsx = join(
    root,
    "apps",
    "host",
    "node_modules",
    "tsx",
    "dist",
    "cli.mjs",
  );
  if (!existsSync(tsx)) {
    throw new Error(`${relative(root, tsx)} is not there: pnpm install first`);
  }
  const started = Date.now();
  const run = spawnSync(node, [tsx, join(replayDir, entry.file)], {
    cwd: root,
    encoding: "utf8",
    timeout: maxSeconds * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  const ran = run.signal === null && run.status === 0;
  return {
    ...entry,
    verdict: !ran
      ? "error"
      : entry.reproduces === null
        ? "reference"
        : entry.reproduces.test(out)
          ? "reproduces"
          : "gone",
    took: seconds(Date.now() - started),
    status: run.status,
    out,
  };
}

/** One line about a check, and whether its finding is still showing. */
function verdictOf(result) {
  switch (result.verdict) {
    case "pass":
      return { line: `ok (${result.distinct} states)`, finding: false };
    case "violated":
      return { line: `VIOLATES ${result.invariant}`, finding: true };
    case "reproduces":
      return { line: "reproduces", finding: true };
    case "gone":
      return { line: "no longer reproduces", finding: false };
    case "reference":
      return { line: "ran (a reference run)", finding: false };
    case "unfinished":
      return {
        line: `stopped after ${maxSeconds}s: not a pass`,
        finding: false,
      };
    default:
      return { line: `error (exit ${result.status})`, finding: false };
  }
}

const pad = (text, width) => String(text).padEnd(width);

function list() {
  console.log(`models in ${relative(root, modelsDir)}`);
  for (const entry of MODELS) {
    console.log(
      `  ${pad(entry.name, 32)}${entry.finding === undefined ? "      " : `${entry.finding}: `}${entry.checks}\n${" ".repeat(34)}at the baseline: ${entry.baseline}`,
    );
  }
  console.log(`\nreplays in ${relative(root, replayDir)}`);
  for (const entry of REPLAYS) {
    console.log(
      `  ${pad(entry.name, 28)}${entry.finding}: ${entry.file}${entry.reproduces === null ? " (a reference run)" : ""}`,
    );
  }
}

/** The checks to run: all of them, or the ones named — and never none. */
function selected(isModels, names) {
  const table = isModels ? MODELS : REPLAYS;
  const lookup = isModels ? model : replay;
  if (flag("--all")) {
    return table;
  }
  if (names.length === 0) {
    throw new Error(
      `name the ${isModels ? "model" : "replay"} to run, or pass --all`,
    );
  }
  return names.map(lookup);
}

async function main() {
  const [command, ...names] = words;
  const isModels = command === "models";
  const isReplay = command === "replay";
  if (command === "list") {
    checkRegistry();
    list();
    return 0;
  }
  if (!isModels && !isReplay) {
    throw new Error(
      "usage: node tools/tla-ts/run.mjs <models|replay|list> [name...|--all] [--verbose] [--expect-clean] [--max-seconds <n>]",
    );
  }
  checkRegistry();
  const chosen = selected(isModels, names);

  let checker;
  if (isModels) {
    const made = rebuildScratch();
    console.log(
      `copies for the checker rebuilt in ${relative(root, scratch)}: ${made.join(", ")}`,
    );
    checker = await cli();
  }

  const results = chosen.map((entry) => {
    process.stdout.write(
      `${isModels ? "checking" : "replaying"} ${entry.name}… `,
    );
    const result = isModels ? checkModel(entry, checker) : checkReplay(entry);
    console.log(`${verdictOf(result).line} (${result.took})`);
    return result;
  });

  // What a check printed: a passing model's only with --verbose, everything else's in full —
  // the checker's error and trace, or all of a replay, which is the evidence itself.
  for (const result of results) {
    if (result.verdict === "pass" && !verbose) {
      continue;
    }
    const text = isModels ? excerpt(result.out).join("\n") : result.out;
    if (text.trim() !== "") {
      console.log(indent(text));
    }
  }

  const broken = results.filter((result) =>
    ["error", "unfinished"].includes(result.verdict),
  );
  const left = results.filter((result) => verdictOf(result).finding);
  const kind = isModels ? "models" : "replays";
  console.log(
    `\n${results.length - broken.length}/${results.length} ${kind} ran to the end`,
  );
  if (left.length > 0) {
    console.log(
      `still showing their finding: ${left.map((result) => `${result.name} (${result.finding})`).join(", ")}`,
    );
  }
  if (broken.length > 0) {
    console.log(
      `did not finish: ${broken.map((result) => `${result.name} (${verdictOf(result).line})`).join(", ")}`,
    );
  }
  if (left.length > 0 && !expectClean) {
    console.log(
      "(a finding left is not a failure here; pass --expect-clean to make it one)",
    );
  }
  return broken.length > 0 || (expectClean && left.length > 0) ? 1 : 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
