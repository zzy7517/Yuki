// Maintainer-only staging. No upload, installation or changes to a user's machine.
import { execFileSync } from "node:child_process";
import { cp, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkSource, digest, pack } from "./layerfs-package.mjs";

export function buildSteps(platform, source, buildImage, sandboxImage) {
  const cargo = [
    "cargo",
    "+1.85.1",
    "build",
    "--release",
    "--locked",
    "-p",
    "layerfs-cli",
    "-p",
    "layerfs-daemon",
  ];
  if (platform === "darwin") {
    return [cargo];
  }
  if (platform !== "linux") {
    throw new Error("Unsupported platform");
  }
  for (const image of [buildImage, sandboxImage]) {
    if (!/^sha256:[a-f0-9]{64}$/u.test(image))
      throw new Error(
        "Specify immutable local Docker image IDs for build and sandbox",
      );
  }
  const worktree = ["python3", "tools/worktree.py"];
  return [
    [
      ...cargo,
      "-p",
      "layerfs-sandbox",
      "--bin",
      "layerfs",
      "--bin",
      "layerfs-daemon",
      "--bin",
      "layerfs-sandbox-helper",
    ],
    [
      ...worktree,
      "register",
      "--worktree",
      source,
      "--owner",
      "yuki",
      "--build-image",
      buildImage,
      "--runtime-image",
      sandboxImage,
      "--sandbox-image",
      sandboxImage,
    ],
    [...worktree, "prepare", "--platform", "linux"],
    ...["daemon", "worker", "helper", "runtime", "seal", "sources"].map(
      (step) => [
        "python3",
        "tools/linux_bundle.py",
        step,
        "--profile",
        "release",
        "--timeout",
        "300",
        "--dest",
        join(source, "target"),
      ],
    ),
  ];
}

async function build(source, out, base, ...images) {
  checkSource(source);
  let resources;
  for (const [command, ...args] of buildSteps(
    process.platform,
    source,
    ...images,
  )) {
    if (args[1] === "register") {
      resources = execFileSync(command, args, {
        cwd: source,
        encoding: "utf8",
      }).trim();
      if (!resources) {
        throw new Error("Missing worktree registration");
      }
    } else {
      if (resources) {
        args.push("--resources", resources);
      }
      execFileSync(command, args, { cwd: source, stdio: "inherit" });
    }
  }
  checkSource(source);
  if (process.platform === "linux") {
    await cp(
      join(source, "target/bundle/sources"),
      join(out, "sources", process.arch),
      { recursive: true },
    );
  }
  return pack(source, out, base);
}

// Generate the host's static JSON from the actual staging directories, without
// trusting an online manifest, accepting duplicate targets or publishing anything.
export async function catalog(directories) {
  const result = {};
  for (const dir of directories) {
    const entries = JSON.parse(
      await readFile(join(dir, "packages.json"), "utf8"),
    );
    for (const [target, pin] of Object.entries(entries)) {
      if (!/^(linux|darwin)-(arm64|x64)$/u.test(target) || result[target]) {
        throw new Error("Unknown or duplicate target: " + target);
      }
      const { url, sha256 } = pin;
      const parsed = new URL(url);
      const file = `${sha256}.tar.gz`;
      if (
        !/^[a-f0-9]{64}$/u.test(sha256) ||
        parsed.protocol !== "https:" ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash ||
        !parsed.pathname.endsWith(`/${file}`) ||
        (await digest(join(dir, file))) !== sha256
      ) {
        throw new Error("Invalid release package: " + target);
      }
      result[target] = { sha256, url };
    }
  }
  if (Object.keys(result).length === 0) {
    throw new Error("No release packages");
  }
  return result;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [action, ...args] = process.argv.slice(2);
  if (action === "catalog") {
    console.log(JSON.stringify(await catalog(args), null, 2));
  } else if (action === "build" && args.length >= 2) {
    console.log(
      await build(resolve(args[0]), resolve(args[1]), ...args.slice(2)),
    );
  } else {
    throw new Error(
      "Expected build <checkout> <out> [https-base] [build-id sandbox-id] or catalog <out>...",
    );
  }
}
