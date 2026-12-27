// Package a trusted, prebuilt LayerFS checkout for Yuki. No publishing or system installation.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  cp,
  stat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cleanCheckoutHead } from "./release-checkout.mjs";
import release from "../packages/reposcan/src/layerfs/release.json" with {
  type: "json",
};

export const { revision } = release;

export async function digest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

export function checkSource(source) {
  if (cleanCheckoutHead(source) !== revision) {
    throw new Error(`Use a clean LayerFS v${release.version} checkout`);
  }
}

async function checkBundle(bundle, meta) {
  const files = meta.files ?? {};
  for (const name of [
    "layerfs",
    "layerfs-daemon",
    "layerfs-sandbox-helper",
    "sandbox-image.tar",
    "licenses/SOURCES",
    "runtime/bin/bash",
    "runtime/bin/busybox",
  ]) {
    if (!files[name]) {
      throw new Error(`Incomplete Linux bundle: ${name}`);
    }
  }
  for (const [name, hash] of Object.entries(files)) {
    if (
      name.startsWith("/") ||
      name.split("/").includes("..") ||
      (await digest(join(bundle, name))) !== hash
    ) {
      throw new Error("Invalid Linux bundle entry: " + name);
    }
  }
}

export async function pack(source, out, base = "", profile = "release") {
  if (
    !["darwin", "linux"].includes(process.platform) ||
    !["arm64", "x64"].includes(process.arch)
  ) {
    throw new Error("Unsupported build platform");
  }
  if (!["debug", "release"].includes(profile)) {
    throw new Error("Expected debug or release");
  }
  if (base) {
    const url = new URL(base);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.hash ||
      url.search
    ) {
      throw new Error("Expected an HTTPS distribution directory");
    }
  }
  out = resolve(out);
  const target = `${process.platform}-${process.arch}`;
  const cli = join(source, "target", profile);
  await mkdir(out, { recursive: true });
  const temp = await mkdtemp(join(out, "package-"));
  const archive = join(temp, "package.tar.gz");
  try {
    await mkdir(join(temp, "bin"));
    for (const name of ["layerfs", "layerfs-daemon"]) {
      await copyFile(join(cli, name), join(temp, "bin", name));
    }
    await copyFile(join(source, "LICENSE"), join(temp, "LICENSE"));
    const entries = ["bin", "LICENSE"];
    if (process.platform === "linux") {
      const platform =
        process.arch === "arm64" ? "linux-aarch64" : "linux-x86_64";
      const bundle = join(source, "target", "bundle", platform);
      const meta = JSON.parse(
        await readFile(join(bundle, "bundle.json"), "utf8"),
      );
      if (
        meta.version !== release.version ||
        meta.platform !== platform ||
        meta.profile !== profile ||
        meta.source?.head !== revision ||
        meta.source?.dirty !== false
      ) {
        throw new Error(
          `Use a clean, matching LayerFS ${release.version} Linux bundle`,
        );
      }
      await checkBundle(bundle, meta);
      await cp(bundle, join(temp, "bundle", platform), {
        recursive: true,
        dereference: true,
      });
      entries.push("bundle");
    }
    // Normalize tar ownership, timestamps, order and gzip header on both platforms.
    execFileSync(
      "python3",
      [
        "-c",
        `
import gzip, sys, tarfile
def normalize(entry):
    if not (entry.isfile() or entry.isdir()):
        raise ValueError(entry.name)
    entry.uid = entry.gid = entry.mtime = 0
    entry.uname = entry.gname = ""
    entry.mode = 0o755 if entry.isdir() or entry.mode & 0o111 else 0o644
    return entry
with open(sys.argv[1], "xb") as file, gzip.GzipFile(filename="", mode="wb", fileobj=file, mtime=0) as stream:
    with tarfile.open(mode="w", fileobj=stream) as archive:
        for name in sys.argv[2:]:
            archive.add(name, filter=normalize)
`,
        archive,
        ...entries,
      ],
      { cwd: temp },
    );
    const archiveInfo = await stat(archive);
    if (archiveInfo.size > 2 * 1024 ** 3) {
      throw new Error("Oversized LayerFS archive");
    }
    const sha256 = await digest(archive);
    const name = `${sha256}.tar.gz`;
    const catalog = join(out, "packages.json");
    const packages = JSON.parse(
      await readFile(catalog, "utf8").catch((error) => {
        if (error.code === "ENOENT") {
          return "{}";
        }
        throw error;
      }),
    );
    packages[target] = {
      sha256,
      url: base ? `${base.replace(/\/$/u, "")}/${name}` : "",
    };
    await rename(archive, join(out, name));
    const next = `${catalog}.${randomUUID()}`;
    await writeFile(next, `${JSON.stringify(packages, null, 2)}\n`, {
      flag: "wx",
    });
    await rename(next, catalog);
    return name;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [source, out, base, profile] = process.argv.slice(2);
  if (!source || !out) {
    throw new Error(
      "Usage: node scripts/layerfs-package.mjs <checkout> <output> [https-base] [profile]",
    );
  }
  checkSource(source);
  console.log(await pack(resolve(source), resolve(out), base, profile));
}
