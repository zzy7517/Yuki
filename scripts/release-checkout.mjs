import { execFileSync } from "node:child_process";

/** A release must include only committed sources, even when git status hides new files. */
export function cleanCheckoutHead(cwd) {
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  if (git("status", "--porcelain", "--untracked-files=normal")) {
    return null;
  }
  return git("rev-parse", "HEAD");
}
