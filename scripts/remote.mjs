#!/usr/bin/env node
/**
 * Yuki's remote program, bundled:  node scripts/remote.mjs build [--no-minify] [--out <dir> [--as <dir>]]
 *
 * Two CommonJS files under `apps/remote/dist/`, so that a machine reached over ssh needs nothing
 * but a Node to run them:
 *
 * - `yuki-remote.cjs`, the program, with everything the daemon needs in it —
 *   `@botiverse/oar`, `@yuki/places`, `@yuki/reposcan`, `@yuki/runtimes` and the
 *   packages they pull in. The host sends it as it is and names the build by its sha256
 *   (`apps/host/src/ssh/deploy.ts`), and the daemon says the same hash of itself in `hello`.
 * - `yuki-remote-relay.cjs`, the relay alone (`relay-main.ts`): a few kilobytes, run by the
 *   host for every connection (`connect`). It is apart because a file is loaded whole: from the
 *   program's file the relay took 160 ms and 87 MB for what is a copy between two streams, where
 *   alone it takes 45 ms and 51 MB, little more than node itself.
 *
 * CommonJS, and minified. CommonJS because an ESM bundle must hoist every static import of a
 * lazily loaded module to its top level, and oar imports the Pi SDK statically in a module it
 * loads only for the Pi runtime: the file then cannot even be loaded where that SDK is not
 * (the spike's finding). In CommonJS the `require()` stays inside the module's lazy initializer.
 * oar's optional dependencies are left out on purpose (the Pi SDK alone would be 18 MB), and the
 * daemon says the Pi runtime is not in the build.
 *
 * What is bundled is named in the file: a line at its top, and `node yuki-remote.cjs
 * licenses`, which prints every package's notice (oar is Apache-2.0; undici, zod, the ACP SDK
 * and js-yaml, which oar depends on, are MIT), gathered here from each package's own files.
 *
 * `import.meta` does not exist in CommonJS: the three properties the sources use (`url`,
 * `resolve`, `dir`) are replaced at build time by functions the banner defines from
 * `__filename`.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, join, relative, resolve } from "node:path";
import process from "node:process";

const root = resolve(import.meta.dirname, "..");
const app = join(root, "apps", "remote");
const argv = process.argv.slice(2);
const args = new Set(argv);
const minify = !args.has("--no-minify");
/** `--out <dir>`: write the build elsewhere than `apps/remote/dist` (an update builds into a
 *  directory beside it); `--as <dir>`: the directory the files will be in when they are used, which
 *  is what `yuki-remote.meta.json` names (it names from the checkout's root). Both relative to it. */
const option = (name, fallback) => {
  const at = argv.indexOf(name);
  return at < 0 || argv[at + 1] === undefined
    ? fallback
    : resolve(root, argv[at + 1]);
};
const dist = option("--out", join(app, "dist"));
const asDir = option("--as", dist);

// Use the same bytes for both esbuild passes, the relay and injected data.
// Re-read them only to detect edits before publishing the artifacts.
const snapshot = new Map();
function input(name) {
  if (!snapshot.has(name)) {
    snapshot.set(name, readFileSync(join(root, name)));
  }
  return snapshot.get(name);
}
for (const name of [
  "scripts/remote.mjs",
  "tsconfig.base.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "LICENSE",
  ...readdirSync(join(root, "patches")).map((file) => `patches/${file}`),
]) {
  input(name);
}

/** Where esbuild is: the remote package's own devDependency, found from its manifest. */
const esbuild = await import(
  createRequire(join(app, "package.json")).resolve("esbuild")
);

const appPackage = JSON.parse(
  input("apps/remote/package.json").toString("utf8"),
);
// oar's manifest does not export itself: read where the package is linked.
const oarPackage = JSON.parse(
  input("apps/remote/node_modules/@botiverse/oar/package.json").toString(
    "utf8",
  ),
);

/**
 * oar's optional dependencies and optional peers: the Pi SDK, Cursor's SDK, DSH's own MCP
 * client. They are absent on most machines and oar imports them only on first use of that
 * runtime; `@deepseek-ai/dsh-mcp-client` is not even declared (the DSH runtime imports it).
 */
const external = ["@earendil-works/*", "@cursor/sdk", "@deepseek-ai/*"];

// esbuild's metafile omits the package and TypeScript configuration used to
// resolve each workspace. Record these as soon as the workspace is reached.
const workspaces = new Set();
function workspaceOf(name) {
  if (name.includes("/node_modules/")) {
    return undefined;
  }
  return /^((?:apps|packages)\/[^/]+)\//u.exec(name)?.[1];
}

/** In CommonJS there is no import.meta: the three properties the sources use, from `__filename`. */
const cjsMetaPlugin = {
  name: "import-meta-for-cjs",
  setup(build) {
    // esbuild converts flags for its Go regexp engine, which has no (?u).
    const filter = new RegExp(/\.(?:[cm]?[jt]s|json)$/u.source);
    build.onLoad({ filter }, (loaded) => {
      const name = relative(root, loaded.path).replaceAll("\\", "/");
      const workspace = workspaceOf(name);
      if (workspace && !workspaces.has(workspace)) {
        workspaces.add(workspace);
        input(`${workspace}/package.json`);
        const tsconfig = `${workspace}/tsconfig.json`;
        if (existsSync(join(root, tsconfig))) {
          input(tsconfig);
        }
      }
      if (name.endsWith(".json")) {
        return workspace ? { contents: input(name), loader: "json" } : null;
      }
      const text = workspace
        ? input(name).toString("utf8")
        : readFileSync(loaded.path, "utf8");
      if (!workspace && !text.includes("import.meta")) {
        return null;
      }
      return {
        contents: text
          .replaceAll("import.meta.resolve(", "__yukiImportMetaResolve(")
          .replaceAll("import.meta.url", "__yukiImportMetaUrl")
          .replaceAll("import.meta.dir", "__yukiImportMetaDir"),
        loader: /\.[cm]?ts$/u.test(loaded.path) ? "ts" : "js",
      };
    });
  },
};

/** The import.meta shims every bundled file begins with. */
const shims = [
  "const __yukiImportMetaUrl = require('node:url').pathToFileURL(__filename).href;",
  "const __yukiImportMetaDir = require('node:path').dirname(__filename);",
  "const __yukiImportMetaResolve = (s) => { try { return require('node:url').pathToFileURL(require.resolve(s)).href; } catch { return s; } };",
];
const banner = [
  `/*! yuki-remote ${appPackage.version}: Yuki's remote program (Apache-2.0; the repository's LICENSE).`,
  ` * Bundles @botiverse/oar ${oarPackage.version} (Apache-2.0) and the packages it depends on, @yuki/browser-engine, @yuki/places (MIT), @yuki/reposcan and @yuki/runtimes (Apache-2.0) and their packages;`,
  ` * the notice of each is printed by: node yuki-remote.cjs licenses`,
  ` * A single CommonJS file so that a machine needs nothing but Node to run it; do not edit: built by scripts/remote.mjs. */`,
  ...shims,
].join("\n");
const relayBanner = [
  `/*! yuki-remote ${appPackage.version}, the relay of Yuki's remote program (Apache-2.0; the repository's LICENSE): built by scripts/remote.mjs; do not edit. */`,
  ...shims,
].join("\n");

mkdirSync(dist, { recursive: true });
const outfile = join(dist, "yuki-remote.cjs");
const relayOutfile = join(dist, "yuki-remote-relay.cjs");
const defines = (licenses) => ({
  __OAR_VERSION__: JSON.stringify(oarPackage.version),
  __REMOTE_VERSION__: JSON.stringify(appPackage.version),
  __LICENSES__: JSON.stringify(licenses),
});
/**
 * A file of the build is written beside its name and moved into it when it is whole. The tests
 * build in every worker of a run at once, and a daemon is started from the program's file, or
 * the host reads the file to send it, while another worker's build has it open: half-written it
 * says another hash of itself, and empty it is no program at all. What is left beside a name
 * when the build fails is taken away on the way out.
 */
const parts = new Set();
const partOf = (path) => {
  const part = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.part`;
  parts.add(part);
  return part;
};
const whole = (part, path) => {
  renameSync(part, path);
  parts.delete(part);
};
const writeWhole = (path, text) => {
  const part = partOf(path);
  writeFileSync(part, text);
  whole(part, path);
};
process.on("exit", () => {
  for (const part of parts) {
    rmSync(part, { force: true });
  }
});

const libraryRoot = "packages/machine-library/src";
const libraryMigrations = JSON.parse(
  input(`${libraryRoot}/library-migrations.json`).toString("utf8"),
).map((name) => ({
  name,
  sql: input(`${libraryRoot}/migrations/${name}.sql`).toString("utf8"),
}));

/** One file of the build: everything the entry reaches, in CommonJS, with the import.meta shims. */
const bundle = (entry, out, bannerText, licenses) =>
  esbuild.build({
    entryPoints: [join(app, "src", entry)],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node24",
    outfile: out,
    plugins: [cjsMetaPlugin],
    banner: { js: bannerText },
    external,
    define: {
      ...defines(licenses),
      __LIBRARY_MIGRATIONS__: JSON.stringify(libraryMigrations),
    },
    minify,
    legalComments: "eof",
    metafile: true,
    logLevel: "warning",
    absWorkingDir: root,
  });

function noticeInput(path, own) {
  if (own) {
    return input(relative(root, path).replaceAll("\\", "/")).toString("utf8");
  }
  return readFileSync(path, "utf8");
}

/** The notices of a build: read from what the last build bundled (the metafile is kept beside the file). */
async function licensesOf(result) {
  const seen = new Map();
  for (const path of Object.keys(result.metafile.inputs)) {
    // Through pnpm's store layout: node_modules/.pnpm/<name>@<version>[_peers]/node_modules/<name>/...
    const match =
      /node_modules\/\.pnpm\/([^/]+)\/node_modules\/((?:@[^/]+\/)?[^/]+)\//u.exec(
        path,
      );
    // A workspace package is linked, not stored: its files are under `packages/<dir>/` in this
    // repository, and its name is the one its manifest gives (`@yuki/places` for `places`).
    const workspace = /^packages\/([^/]+)\//u.exec(path);
    if (match === null && workspace === null) {
      continue;
    }
    if (match !== null && seen.has(match[2])) {
      continue;
    }
    const spec = match === null ? "" : match[1].replace(/_.*$/u, "");
    const dir =
      match === null
        ? resolve(root, "packages", workspace[1])
        : // The metafile names files relative to the working directory the build was given.
          resolve(root, path.slice(0, match.index + match[0].length - 1));
    const own = match === null;
    let pkg = {};
    try {
      pkg = JSON.parse(noticeInput(join(dir, "package.json"), own));
    } catch {
      // Not a package with a manifest.
    }
    const name =
      match === null ? (pkg.name ?? `@yuki/${workspace[1]}`) : match[2];
    if (name === undefined || seen.has(name)) {
      continue;
    }
    seen.set(name, { spec, name, dir, own, pkg });
  }
  const notices = [];
  for (const { spec, name, dir, own, pkg } of [...seen.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const file = [
      "LICENSE",
      "LICENSE.md",
      "LICENSE.txt",
      "LICENCE",
      "license",
      "license.md",
    ].find((one) => existsSync(join(dir, one)));
    // A workspace package of this repository has no file of its own: the repository's LICENSE is
    // the notice it ships under.
    const at =
      file === undefined
        ? own && existsSync(join(root, "LICENSE"))
          ? join(root, "LICENSE")
          : undefined
        : join(dir, file);
    const text = at === undefined ? "" : noticeInput(at, own).trim();
    notices.push({
      name,
      version:
        pkg.version ?? (spec.slice(spec.lastIndexOf("@") + 1) || "0.0.0"),
      license:
        typeof pkg.license === "string"
          ? pkg.license
          : pkg.licenses
            ? JSON.stringify(pkg.licenses)
            : "UNKNOWN",
      homepage: pkg.homepage ?? pkg.repository?.url ?? "",
      notice: text,
    });
  }
  return notices;
}

// First without the notices, to learn what is bundled; then with them in the file. Only the
// second is the program's file: the first is gone when the build ends.
let result = await bundle("main.ts", partOf(outfile), banner, "");
const notices = await licensesOf(result);
const licenseText = [
  `yuki-remote ${appPackage.version}: the notices of everything bundled in this file.`,
  `Yuki's remote program is Apache-2.0 (the repository's LICENSE).`,
  "",
  ...notices.flatMap((one) => [
    `== ${one.name}@${one.version} (${one.license})${one.homepage === "" ? "" : ` <${one.homepage}>`}`,
    one.notice === "" ? "(the package carries no notice file)" : one.notice,
    "",
  ]),
].join("\n");
const program = partOf(outfile);
result = await bundle("main.ts", program, banner, licenseText);
const relay = partOf(relayOutfile);
const relayBuild = await bundle("relay-main.ts", relay, relayBanner, "");

const bytes = readFileSync(program);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const relayBytes = readFileSync(relay);
const relaySha256 = createHash("sha256").update(relayBytes).digest("hex");
const output = Object.values(result.metafile.outputs).find(
  (one) => one.entryPoint !== undefined,
);
const packages = Object.entries(output?.inputs ?? {})
  .map(([path, info]) => ({ path, bytes: info.bytesInOutput }))
  .reduce((all, one) => {
    const match =
      /node_modules\/\.pnpm\/([^/]+)\/node_modules\/((?:@[^/]+\/)?[^/]+)\//u.exec(
        one.path,
      );
    const name = match === null ? "(yuki-remote)" : match[2];
    all.set(name, (all.get(name) ?? 0) + one.bytes);
    return all;
  }, new Map());
// esbuild reports both entry graphs relative to absWorkingDir. Installed dependencies
// are identified by the lockfile and patches, independent of pnpm's store paths.
for (const build of [result, relayBuild]) {
  for (const path of Object.keys(build.metafile.inputs)) {
    const name = path.replaceAll("\\", "/");
    if (workspaceOf(name) && !snapshot.has(name)) {
      throw new Error(`Untracked workspace input: ${name}`);
    }
  }
}
const buildInputs = new Map();
for (const [name, source] of snapshot) {
  if (!source.equals(readFileSync(join(root, name)))) {
    throw new Error(`Remote input changed during build: ${name}`);
  }
  buildInputs.set(name, createHash("sha256").update(source).digest("hex"));
}
const meta = {
  inputs: Object.fromEntries(
    [...buildInputs].sort(([a], [b]) => a.localeCompare(b)),
  ),
  file: relative(root, join(asDir, basename(outfile))),
  bytes: bytes.length,
  sha256,
  relay: {
    file: relative(root, join(asDir, basename(relayOutfile))),
    bytes: relayBytes.length,
    sha256: relaySha256,
  },
  oar: oarPackage.version,
  version: appPackage.version,
  builtAt: new Date().toISOString(),
  minify,
  packages: [...packages.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, size]) => ({ name, bytes: size })),
  notices: notices.map(({ notice: _notice, ...rest }) => rest),
  external: [
    ...new Set(
      (output?.imports ?? [])
        .filter((one) => one.external)
        .map((one) => one.path),
    ),
  ],
};
whole(program, outfile);
whole(relay, relayOutfile);
writeWhole(
  join(dist, "yuki-remote.meta.json"),
  `${JSON.stringify(meta, null, 2)}\n`,
);
console.log(
  `${meta.file}: ${bytes.length} bytes, sha256 ${sha256}, ${meta.packages.length} packages, ${notices.length} notices;\n${meta.relay.file}: ${relayBytes.length} bytes, sha256 ${relaySha256}`,
);
