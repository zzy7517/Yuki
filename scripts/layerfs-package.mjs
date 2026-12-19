// Package a trusted, prebuilt LayerFS checkout for Yuki. No publishing or system installation.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const revision = "1a8d46c24de70d217fa95e510c85beb2575ecfc6";

export async function pack(source, out, base = "", profile = "release") {
  if (
    !["darwin", "linux"].includes(process.platform) ||
    !["arm64", "x64"].includes(process.arch)
  )
    throw new Error("Unsupported build platform");
  if (!["debug", "release"].includes(profile))
    throw new Error("Expected debug or release");
  if (base) {
    const url = new URL(base);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.hash ||
      url.search
    )
      throw new Error("Expected an HTTPS distribution directory");
  }
  const target = process.platform + "-" + process.arch;
  const cli = join(source, "target", profile);
  await mkdir(out, { recursive: true });
  const temp = await mkdtemp(join(out, "package-"));
  const archive = join(temp, "package.tar.gz");
  try {
    await mkdir(join(temp, "bin"));
    for (const name of ["layerfs", "layerfs-daemon"])
      await copyFile(join(cli, name), join(temp, "bin", name));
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
        meta.platform !== platform ||
        meta.profile !== profile ||
        meta.source?.head !== revision ||
        meta.source?.dirty !== false
      )
        throw new Error("Use a clean, matching LayerFS 2.0.0 Linux bundle");
      await cp(bundle, join(temp, "bundle", platform), {
        recursive: true,
        dereference: true,
      });
      entries.push("bundle");
    }
    execFileSync("tar", ["-czf", archive, "-C", temp, ...entries], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    const sha256 = hash.digest("hex");
    const name = sha256 + ".tar.gz";
    const catalog = join(out, "packages.json");
    const packages = JSON.parse(
      await readFile(catalog, "utf8").catch((error) => {
        if (error.code === "ENOENT") return "{}";
        throw error;
      }),
    );
    packages[target] = {
      sha256,
      url: base ? base.replace(/\/$/, "") + "/" + name : "",
    };
    await rename(archive, join(out, name));
    const next = catalog + "." + randomUUID();
    await writeFile(next, JSON.stringify(packages, null, 2) + "\n", {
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
  if (!source || !out)
    throw new Error(
      "Usage: node scripts/layerfs-package.mjs <checkout> <output> [https-base] [profile]",
    );
  const git = (...args) =>
    execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
  if (
    git("rev-parse", "HEAD") !== revision ||
    git("status", "--porcelain", "--untracked-files=no")
  )
    throw new Error("Use a clean LayerFS v2.0.0 checkout");
  console.log(await pack(resolve(source), resolve(out), base, profile));
}
