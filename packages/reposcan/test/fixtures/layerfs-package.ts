import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A native-layout package with the test CLI instead of a kernel mount.
export function layerArchive(root: string, complete = true): Buffer {
  const stage = join(root, "staging");
  const bundle = `bundle/linux-${process.arch === "arm64" ? "aarch64" : "x86_64"}`;
  for (const dir of ["bin", bundle]) {
    mkdirSync(join(stage, dir), { recursive: true });
    const files = ["layerfs", "layerfs-daemon"];
    if (dir === bundle) {
      files.push("layerfs-sandbox-helper");
    }
    for (const file of files) {
      const path = join(stage, dir, file);
      copyFileSync(join(import.meta.dirname, "layerfs.cjs"), path);
      chmodSync(path, 0o700);
    }
  }
  writeFileSync(join(stage, bundle, "bundle.json"), "{}");
  if (complete) {
    writeFileSync(join(stage, bundle, "sandbox-image.tar"), "fixture");
  }
  return execFileSync("tar", ["-czf", "-", "-C", stage, "bin", "bundle"]);
}
